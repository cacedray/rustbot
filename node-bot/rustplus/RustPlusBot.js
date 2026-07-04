const RustPlus = require("@liamcottle/rustplus.js");
const fs = require("fs");
const RustCommandHandler = require("./RustCommandHandler.js");
const PlayerTracker = require("../tracking/PlayerTracker.js");
const { sanitizeForChat } = require("./chatSanitizer.js");
const { diffWatchedListings } = require("./vendingWatch.js");
const { matchItemId } = require("./itemMatcher.js");
const {
	isToolCupboard,
	upkeepMessage,
	diffUpkeepAlerts,
} = require("./upkeep.js");
const { buildStatusEmbed, formatRustTime } = require("./statusPanel.js");
const { RecentMessages } = require("./recentMessages.js");
const { shouldSend } = require("./outboundGate.js");
const { splitForChat } = require("./chatSplit.js");
const { clearInterval } = require("timers");
const e = require("express");
const itemPath = "./rustItems.json";
const paymentPath = "./paymentIds.json";

class RustPlusBot {
	serverName = "undefined";
	// The bot shares the owner's Steam identity in team chat, so steamId can't tell the
	// bot's own lines apart from the owner typing. We remember what we send and match it
	// back on echo: relaySends = lines we've already surfaced to Discord ourselves (Discord
	// relays + dual-surface replies, suppressed from the mirror), botSends = bot replies/alerts
	// (labelled "BOT"). Anything unmatched is a real player. See chat handling below.
	relaySends = new RecentMessages(20);
	botSends = new RecentMessages(50);
	// text -> last-send ms; identical lines within the window are suppressed locally
	// because the server silently drops them anyway (see _sendRaw / outboundGate.js).
	outboundSent = new Map();
	// !watch: itemId -> itemName being watched, and the listing keys already announced
	// (markerId|itemId). Checked each marker poll via diffWatchedListings.
	watchedItems = new Map();
	watchSeen = new Set();
	// !upkeep: monitor (device) ids already alerted as low so the poll doesn't spam;
	// re-arms when upkeep climbs back above the threshold. See checkUpkeep.
	upkeepAlerted = new Set();
	upkeepInterval;
	// Live Discord status panel (pinned, self-editing embed) — see startStatusPanel.
	statusInterval;
	mapInterval;
	connectionInterval;
	connectionTimeout;
	lastHeli = 0;
	heliMarker;
	serverInfo;
	markers = new Set();
	playerMarkers = new Set();
	run = 0;
	size = 0;
	teamInfo;

	constructor(
		botId,
		server,
		port,
		playerId,
		playerToken,
		botManager,
		discordChannelId,
	) {
		this.botId = botId;
		this.server = server;
		this.port = port;
		this.playerId = playerId;
		this.playerToken = playerToken;
		this.botManager = botManager;
		this.discordChannel = discordChannelId;
		this.rustplus = new RustPlus(server, port, playerId, playerToken);

		this.RustCommandHandler = new RustCommandHandler(
			this.rustplus,
			this,
			botManager,
		);
		this.playerTracker = new PlayerTracker(this);
		this.lastConnectAttempt = Date.now();
		this.rustplus.connect();
		this.rustplus.on("connected", () => {
			// startUp() first so the team-chat listener is attached before the greeting is
			// sent — otherwise the greeting's echo races the listener and the "BOT: Rustbot
			// started!" status line is sometimes dropped from the Discord mirror.
			this.startUp();
			this.sendTeamMessage("Rustbot started!");
		});
	}

	startUp() {
		this.allItems = this.initItems();
		this.paymentItems = this.initPayment();
		this.run = 0;

		this.handleTeamCommands();
		this.initMapMarkers();
		this.mapEvents();
		this.setServerInfo();
		this.setTeamInfo();
		this.startConnectionChecker();
		this.playerTracker.start();
		this.startUpkeepChecker();
		this.startStatusPanel();
	}

	cleanupRustplusInstance() {
		if (this.rustplus) {
			this.rustplus.removeAllListeners();
			this.rustplus.disconnect();
		}
	}

	startConnectionChecker() {
		if (this.connectionInterval) {
			clearInterval(this.connectionInterval);
			this.connectionInterval = null;
		}

		if (this.connectionTimeout) {
			clearTimeout(this.connectionTimeout);
			this.connectionTimeout = null;
		}

		this.connectionTimeout = setTimeout(() => {
			this.connectionInterval = setInterval(() => {
				this.keepConAlive();
			}, 5000);
		}, 5000);
	}

	// Give a fresh connect attempt this long before tearing it down again — the old
	// tear-down-every-5s loop aborted every slow handshake ("WebSocket was closed
	// before the connection was established" spam) and could never come back up on
	// a laggy server.
	static CONNECT_GRACE_MS = 15000;

	keepConAlive() {
		const ws = this.rustplus && this.rustplus.websocket;
		if (
			ws &&
			ws.readyState === 0 && // CONNECTING
			Date.now() - (this.lastConnectAttempt || 0) < RustPlusBot.CONNECT_GRACE_MS
		) {
			return; // handshake still in flight — let it finish
		}
		if (
			!this.rustplus ||
			!this.rustplus.websocket ||
			!this.rustplus.isConnected()
		) {
			if (this.rustplus && this.rustplus.websocket) {
				console.log(this.rustplus.websocket.readyState);
			} else {
				console.log("rustplus websocket not initialized or already closed");
			}

			this.lastConnectAttempt = Date.now();
			clearInterval(this.mapInterval);

			this.cleanupRustplusInstance();

			this.rustplus = new RustPlus(
				this.server,
				this.port,
				this.playerId,
				this.playerToken,
			);
			this.RustCommandHandler = new RustCommandHandler(
				this.rustplus,
				this,
				this.botManager,
			);
			try {
				this.rustplus.connect();
			} catch (err) {
				console.log(this.botId + "timed out. Reconnecting...");
			}

			this.rustplus.on("connected", () => {
				// See note above: attach the listener (startUp) before the greeting so the
				// "BOT: Rustbot started!" status line reliably mirrors to Discord.
				this.startUp();
				this.sendTeamMessage("Rustbot started!");
			});
		}
	}

	setDiscordChannel(channelId) {
		this.discordChannel = channelId;
	}

	setTeamInfo() {
		this.rustplus.getTeamInfo((msg) => {
			this.teamInfo = msg.response.teamInfo;
		});
	}

	setServerInfo() {
		this.rustplus.getInfo((res) => {
			if (res.response.info) {
				this.serverInfo = res.response.info;
				this.serverName = res.response.info.name;
				this.botManager.sendNameUpdate(this.botId, this.serverName);
			}
		});
	}

	toggleHDeviceDirect(args) {
		const parts = args.split(/\s+/);
		if (parts.length == 0) {
			//TODO: General search for items in shop without payment item
			this.sendTeamMessage('Wrong syntax! Use !toggleH "deviceID"');
			return;
		}

		this.rustplus.getEntityInfo(parts[0], (message) => {
			if (!message.response.entityInfo) {
				return;
			}

			this.isOn = message.response.entityInfo.payload.value != null;
			this.rustplus.setEntityValue(parts[0], !this.isOn, (res) => {
				//console.log(res.response)
			});
		});
		this.devideId = null;
		this.isOn = null;
	}

	addDevice(args) {
		const parts = args.split(/\s+/);
		if (parts.length <= 1) {
			this.sendTeamMessage(
				'Wrong syntax! Use !addDevice "devicename" "deviceid"',
			);
			return;
		}
		this.botManager.addDevice(this.botId, parts[0], parts[1]);
	}

	toggleDevice(args) {
		const parts = args.split(/\s+/);
		if (parts.length == 0) {
			this.sendTeamMessage('Wrong syntax! Use !toggle "devicename"');
			return;
		}

		this.botManager.getDeviceId(this.botId, parts[0]).then((id) => {
			if (!id) {
				this.sendTeamMessage("Device not found!");
				return;
			}

			this.rustplus.getEntityInfo(id, (message) => {
				this.isOn = message.response.entityInfo.payload.value != null;
				this.rustplus.setEntityValue(id, !this.isOn, (res) => {
					this.sendTeamMessage(
						parts[0] + " is now turned " + (this.isOn ? "off" : "on"),
					);
				});
			});
		});
		this.isOn = null;
	}

	stop() {
		if (this.mapInterval) {
			clearInterval(this.mapInterval);
			this.mapInterval = null;
		}

		if (this.connectionInterval) {
			clearInterval(this.connectionInterval);
			this.connectionInterval = null;
		}

		if (this.connectionTimeout) {
			clearTimeout(this.connectionTimeout);
			this.connectionTimeout = null;
		}

		if (this.upkeepInterval) {
			clearInterval(this.upkeepInterval);
			this.upkeepInterval = null;
		}

		if (this.statusInterval) {
			clearInterval(this.statusInterval);
			this.statusInterval = null;
		}

		this.cleanupRustplusInstance();
	}

	handleTeamCommands() {
		this.rustplus.on("message", (message) => {
			if (message.broadcast && message.broadcast.teamMessage) {
				this.RustCommandHandler.handleTeamMessage(message, this.discordChannel);
			}
		});
	}

	// The one place bytes leave for team chat. Drops (with a log line) instead of
	// throwing when the socket is down, suppresses an identical line inside the
	// duplicate window (the server silently drops those — they look "refused"),
	// and always captures the server's verdict so a real refusal is visible in
	// the logs. Returns true only if the message was actually handed to the socket.
	static DUPLICATE_SEND_WINDOW_MS = 5000;

	_sendRaw(text, callback) {
		if (!this.rustplus || !this.rustplus.websocket || !this.rustplus.isConnected()) {
			console.log("chat send skipped (disconnected):", JSON.stringify(text));
			return false;
		}
		if (!shouldSend(this.outboundSent, text, Date.now(), RustPlusBot.DUPLICATE_SEND_WINDOW_MS)) {
			console.log("chat send skipped (duplicate within 5s):", JSON.stringify(text));
			return false;
		}
		const cb =
			callback ||
			((resp) => {
				const err = resp && resp.response && resp.response.error;
				if (err)
					console.log(
						"chat send rejected:",
						JSON.stringify(err),
						"text:",
						JSON.stringify(text),
					);
			});
		try {
			this.rustplus.sendTeamMessage(text, cb);
			return true;
		} catch (err) {
			console.log("chat send failed:", err.message, "text:", JSON.stringify(text));
			return false;
		}
	}

	sendTeamMessage(message, callback) {
		// The server truncates past 128 chars (silently — response still "ok"), so long
		// lines go out as word-boundary chunks. Each chunk echoes separately, so each
		// is remembered (only if it really went out) for the "BOT" labelling — the bot
		// shares the owner's Steam identity, echoes can't be told apart by steamId.
		for (const text of splitForChat(sanitizeForChat(message))) {
			if (this._sendRaw(text, callback)) this.botSends.remember(text);
		}
	}

	// Reply to a command/tracker action on both surfaces with surface-appropriate text.
	// In-game gets `gameText` ASCII-sanitized (Rust drops non-ASCII chat) and its echo's
	// Discord mirror is suppressed, so we can post `discordText` to the bound channel
	// verbatim — Discord renders Unicode (real player names) fine and can carry a longer,
	// richer variant. Pass discordText=null to skip Discord; gameText=null to skip in-game.
	replyDual(gameText, discordText, callback) {
		if (gameText != null) {
			// Suppress these lines' mirror — Discord receives discordText below, unfiltered.
			for (const text of splitForChat(sanitizeForChat(gameText))) {
				if (this._sendRaw(text, callback)) this.relaySends.remember(text);
			}
		}
		if (discordText != null && this.discordChannel) {
			this.botManager.sendMessageToBoundChannels(
				this.discordChannel,
				`BOT: ${discordText}`,
			);
		}
	}

	// Relay a plain Discord message into the in-game team chat as "<user>: <text>".
	// Remembered (as a relay, not a bot line) so the mirror-back drops it instead of
	// echoing Discord → Discord, and it doesn't read as "BOT".
	relayChatToGame(discordUser, text) {
		for (const line of splitForChat(sanitizeForChat(`${discordUser}: ${text}`))) {
			if (this._sendRaw(line)) this.relaySends.remember(line);
		}
	}

	// True (and forgets it) if `content` is a line we just relayed from Discord, so
	// the team-chat→Discord mirror can drop it instead of echoing Discord to Discord.
	consumeRelayedEcho(content) {
		return this.relaySends.consume(content);
	}

	// True (and forgets it) if `content` is a line the bot itself sent (a command reply
	// or event alert), so the mirror labels it "BOT". A line the owner typed won't match.
	consumeBotEcho(content) {
		return this.botSends.consume(content);
	}

	// Player tracking (BattleMetrics) — see tracking/PlayerTracker.js
	trackPlayer(args) {
		this.playerTracker.track(args);
	}

	untrackPlayer(args) {
		this.playerTracker.untrack(args);
	}

	wipeInfo(args) {
		this.playerTracker.wipe();
	}

	listTracked() {
		this.playerTracker.list();
	}

	// Hand team lead to another teammate. Rust only lets the current leader
	// promote, and the request goes out under the bot's identity — so this only
	// works while the bot itself is the team leader.
	promoteToLeader(args) {
		const targetName = (args || "").trim();
		if (!targetName) {
			this.sendTeamMessage('Wrong syntax! Use !promote "playername"');
			return;
		}

		this.rustplus.getTeamInfo((msg) => {
			const teamInfo = msg.response && msg.response.teamInfo;
			if (!teamInfo) {
				this.sendTeamMessage("Couldn't read team info, try again.");
				return;
			}

			const botIsLeader =
				teamInfo.leaderSteamId &&
				teamInfo.leaderSteamId.toString() === String(this.playerId);
			if (!botIsLeader) {
				this.sendTeamMessage(
					"Can't give lead because the bot owner isn't the team owner.",
				);
				return;
			}

			const target = targetName.toLowerCase();
			const member =
				teamInfo.members.find((m) => m.name.toLowerCase() === target) ||
				teamInfo.members.find((m) => m.name.toLowerCase().includes(target));

			if (!member) {
				this.sendTeamMessage('Player "' + targetName + '" is not in the team.');
				return;
			}

			if (member.steamId.toString() === teamInfo.leaderSteamId.toString()) {
				this.sendTeamMessage(member.name + " is already team leader.");
				return;
			}

			this.rustplus.sendRequest(
				{ promoteToLeader: { steamId: member.steamId } },
				(response) => {
					if (response.response && response.response.error) {
						this.sendTeamMessage(
							"Failed to give lead: " + response.response.error.error,
						);
					} else {
						this.sendTeamMessage("Gave team lead to " + member.name + ".");
						this.teamInfo = teamInfo;
					}
				},
			);
		});
	}

	initMapMarkers() {
		this.rustplus.getMapMarkers((message) => {
			if (message.response.mapMarkers != null) {
				for (let marker of message.response.mapMarkers.markers) {
					//So cargo and heli stil trigger if rust bot started while already out
					if (marker.type != 8 && marker.type != 5) {
						this.markers.add(marker.id);
					}
				}
			}
		});
	}

	initItems() {
		try {
			const raw = fs.readFileSync(itemPath, "utf8");
			return JSON.parse(raw);
		} catch (e) {
			console.log("No item file found.");
			return {};
		}
	}

	initPayment() {
		try {
			const raw = fs.readFileSync(paymentPath, "utf8");
			return JSON.parse(raw);
		} catch (e) {
			console.log("No item file found.");
			return {};
		}
	}

	heliInfo() {
		if (this.lastHeli == 0) {
			this.sendTeamMessage("Patrol Helicopter hasnt been seen yet.");
		} else {
			if (this.heliMarker) {
				this.sendTeamMessage(
					"Patrol helicopter is currently in " +
						this.mapCoords(this.heliMarker),
				);
			} else {
				if (this.heliLeft) {
					let minutes = Math.floor((Date.now() - this.heliLeft) / 1000 / 60);
					this.sendTeamMessage("Last Heli left " + minutes + " minutes ago.");
					return;
				}
				let minutes = Math.floor((Date.now() - this.lastHeli) / 1000 / 60);
				this.sendTeamMessage("Last heli spawned " + minutes + " minutes ago.");
			}
		}
	}

	cargoInfo() {
		if (!this.lastCargo) {
			this.sendTeamMessage("Cargo hasnt been seen yet.");
		} else {
			if (this.cargoMarker) {
				this.sendTeamMessage(
					"Cargo is currently in " + this.mapCoords(this.cargoMarker),
				);
			} else {
				if (this.cargoLeft) {
					let minutes = Math.floor((Date.now() - this.cargoLeft) / 1000 / 60);
					this.sendTeamMessage("Last Cargo left " + minutes + " minutes ago.");
					return;
				}
				let minutes = Math.floor((Date.now() - this.lastCargo) / 1000 / 60);
				this.sendTeamMessage("Cargo spawned " + minutes + " minutes ago.");
			}
		}
	}

	largeInfo() {
		if (this.lastLarge) {
			let minutes = Math.floor((Date.now() - this.lastLarge) / 1000 / 60);
			this.sendTeamMessage("Last Large called " + minutes + " minutes ago.");
		} else {
			this.sendTeamMessage("Large hasnt been called yet");
		}
	}

	smallInfo() {
		if (this.lastSmall) {
			let minutes = Math.floor((Date.now() - this.lastSmall) / 1000 / 60);
			this.sendTeamMessage("Last Small called " + minutes + " minutes ago.");
		} else {
			this.sendTeamMessage("Small hasnt been called yet");
		}
	}

	heliDownCheck(markers) {
		if (this.heliMarker && !markers.has(this.heliMarker.id)) {
			this.sendTeamMessage(
				"Patrol Helicopter down in " + this.mapCoords(this.heliMarker),
			);
			this.heliLeft = Date.now();
			this.heliMarker = null;
		}
	}

	cargoLeftCheck(markers) {
		if (this.cargoMarker && !this.markers.has(this.cargoMarker.id)) {
			this.sendTeamMessage("Cargo left.");
			this.cargoLeft = Date.now();
			this.cargoMarker = null;
		}
	}

	isRigCH4(rig, marker) {
		if (!rig || !marker) return false;

		const dx = rig.x - marker.x;
		const dy = rig.y - marker.y;
		const distance = Math.sqrt(dx * dx + dy * dy);

		return distance <= 600;
	}

	checkOilCall(marker) {
		const large = this.map.monuments.find((m) => m.token === "large_oil_rig");

		if (this.isRigCH4(large, marker)) {
			this.sendTeamMessage("Large rig getting called.");
			this.lastLarge = Date.now();
		}

		const small = this.map.monuments.find((m) => m.token === "oil_rig_small");

		if (this.isRigCH4(small, marker)) {
			this.sendTeamMessage("Small rig getting called.");
			this.lastSmall = Date.now();
		}
	}

	refreshMapMarkers() {
		if (this.run === 0) {
			this.run = 1;
			return;
		}

		this.rustplus.getMapMarkers((message) => {
			if (!message.response.mapMarkers) {
				return;
			}

			this.playerDiedCheck();
			for (let marker of message.response.mapMarkers.markers) {
				if (!this.markers.has(marker.id)) {
					if (marker.type === 3) {
						this.sendTeamMessage(
							"New Vendy placed in " + this.mapCoords(marker),
						);
					}
					if (marker.type === 8) {
						this.sendTeamMessage("Heli spawned in " + this.mapCoords(marker));
						this.heliLeft = null;
						this.lastHeli = Date.now();
					}
					if (marker.type === 5) {
						this.sendTeamMessage("Cargo spawned in " + this.mapCoords(marker));
						this.cargoLeft = null;
						this.lastCargo = Date.now();
					}
					if (marker.type === 4) {
						this.checkOilCall(marker);
					}
				}

				if (marker.type === 8) {
					this.heliMarker = marker;
				}
				if (marker.type === 5) {
					this.cargoMarker = marker;
				}
			}

			this.markers = new Set();
			for (let marker of message.response.mapMarkers.markers) {
				this.markers.add(marker.id);
			}

			this.checkWatchedItems(message.response.mapMarkers.markers);

			this.heliDownCheck(this.markers);
			this.cargoLeftCheck(this.markers);
		});
	}

	getItemIdbyName(itemName) {
		// Fuzzy: exact name still wins, then alias / prefix / substring / closest-match
		// so `sulf` -> Sulfur, `ak`/`rifle` -> Assault Rifle, typos resolve, gibberish
		// -> null. See rustplus/itemMatcher.js.
		return matchItemId(this.allItems, itemName);
	}

	getPaymentId(payment) {
		const item = this.paymentItems.find(
			(obj) => obj.name.toLowerCase() === payment.toLowerCase(),
		);
		return item ? item.itemId : null;
	}

	// Reverse lookup for a currency/item id → display name. Shop currencies can be
	// any item, so check the full item table first, then the payment shorthands.
	getItemNameById(itemId) {
		const item = this.allItems.find((obj) => obj.itemId == itemId);
		if (item) return item.itemName;
		const payment = this.paymentItems.find((obj) => obj.itemId == itemId);
		return payment ? payment.name : "unknown";
	}

	handlePlayerDeath(player) {
		this.sendTeamMessage(player.name + " died in " + this.mapCoords(player));
	}

	playerDiedCheck() {
		this.rustplus.getTeamInfo((msg) => {
			if (msg.response.teamInfo) {
				for (let member of msg.response.teamInfo.members) {
					if (
						!member.isAlive &&
						this.teamInfo.members.some(
							(m) => m.steamId.equals(member.steamId) && m.isAlive,
						)
					) {
						this.handlePlayerDeath(member);
					}
				}
				this.teamInfo = msg.response.teamInfo;
			}
		});
	}

	calculatePrices(args) {
		const parts = args.split(/\s+/);
		if (parts.length == 1) {
			//TODO: General search for items in shop without payment item
			this.sendTeamMessage('Wrong syntax! Try: !price "payment" "item"');
			return;
		}

		const payment = parts[0];
		const paymentId = this.getPaymentId(payment);
		var itemId, itemName;

		if (!paymentId) {
			//CASE FOR DIREKT ITEM LOOKUP
			itemName = parts.join(" ");
			itemId = this.getItemIdbyName(itemName);
		} else {
			//ITEM LOOKUP WITH PAYMENT METHOD
			itemName = parts.slice(1).join(" ");
			itemId = this.getItemIdbyName(itemName);
		}

		if (!itemId) {
			this.sendTeamMessage('No item found! Try: !price "payment" "item"');
			return;
		}

		this.rustplus.getMapMarkers((message) => {
			const allMapMarkers = message.response.mapMarkers.markers;

			if (paymentId) {
				this.specificItemLookup(
					itemId,
					paymentId,
					allMapMarkers,
					payment,
					itemName,
				);
			} else {
				this.direktItemLookup(itemId, allMapMarkers, itemName);
			}
		});
	}

	specificItemLookup(itemId, paymentId, markers, payment, itemName) {
		const sellingShops = [];

		for (let marker of markers) {
			if (marker.type === 3) {
				if (marker.sellOrders) {
					for (let order of marker.sellOrders) {
						if (
							order.itemId == itemId &&
							order.currencyId == paymentId &&
							order.amountInStock > 0
						) {
							sellingShops.push([order, marker]);
						}
					}
				}
			}
		}
		sellingShops.sort((a, b) => a[0].costPerItem - b[0].costPerItem);

		if (sellingShops.length === 0) {
			this.sendTeamMessage(
				"No shop is selling " + itemName + " for " + payment + ".",
			);
			return;
		}

		for (let order of sellingShops.slice(0, 4)) {
			this.sendTeamMessage(
				itemName +
					" selling for " +
					order[0].costPerItem +
					" " +
					payment +
					" in " +
					this.mapCoords(order[1]),
			);
		}
	}

	direktItemLookup(itemId, markers, itemName) {
		const sellingShops = [];

		for (let marker of markers) {
			if (marker.type === 3) {
				if (marker.sellOrders) {
					for (let order of marker.sellOrders) {
						if (order.itemId == itemId && order.amountInStock > 0) {
							sellingShops.push([order, marker]);
						}
					}
				}
			}
		}

		if (sellingShops.length === 0) {
			this.sendTeamMessage("No shop is selling " + itemName + ".");
			return;
		}

		for (let order of sellingShops.slice(0, 6)) {
			this.sendTeamMessage(
				itemName + " selling in " + this.mapCoords(order[1]),
			);
		}
	}

	// !find "<item>" — list up to 5 distinct buying options for an item: the price
	// and which currency (material) it's sold for, plus where. Unlike !price it
	// doesn't need a payment item, and unlike the direkt lookup it shows the cost.
	findItem(args) {
		const itemName = args.trim();
		if (!itemName) {
			this.sendTeamMessage('Wrong syntax! Try: !find "item"');
			return;
		}

		const itemId = this.getItemIdbyName(itemName);
		if (!itemId) {
			this.sendTeamMessage('No item found! Try: !find "item"');
			return;
		}

		this.rustplus.getMapMarkers((message) => {
			const markers = message.response.mapMarkers.markers;
			const orders = [];

			for (let marker of markers) {
				if (marker.type === 3 && marker.sellOrders) {
					for (let order of marker.sellOrders) {
						if (order.itemId == itemId && order.amountInStock > 0) {
							orders.push([order, marker]);
						}
					}
				}
			}

			if (orders.length === 0) {
				this.sendTeamMessage("No shop is selling " + itemName + ".");
				return;
			}

			orders.sort((a, b) => a[0].costPerItem - b[0].costPerItem);

			// Up to 5, skipping duplicate price+currency combos so each line is a
			// genuinely different buying option.
			const seen = new Set();
			let shown = 0;
			for (let [order, marker] of orders) {
				const key = order.costPerItem + "|" + order.currencyId;
				if (seen.has(key)) continue;
				seen.add(key);

				this.sendTeamMessage(
					itemName +
						": " +
						order.costPerItem +
						" " +
						this.getItemNameById(order.currencyId) +
						" in " +
						this.mapCoords(marker),
				);

				if (++shown >= 5) break;
			}
		});
	}

	// !watch "<item>" — alert team chat when the item gets newly listed / restocked in
	// any vending machine. Seeds current listings as already-seen so only future ones
	// alert. !unwatch / !watchlist manage it.
	watchItem(args) {
		const itemName = args.trim();
		if (!itemName) {
			this.sendTeamMessage('Wrong syntax! Try: !watch "item"');
			return;
		}
		const itemId = this.getItemIdbyName(itemName);
		if (!itemId) {
			this.sendTeamMessage('No item found! Try: !watch "item"');
			return;
		}
		if (this.watchedItems.has(itemId)) {
			this.sendTeamMessage("Already watching " + itemName + ".");
			return;
		}
		this.watchedItems.set(itemId, itemName);
		// Seed current listings so we only alert on new/restocked ones from here.
		this.rustplus.getMapMarkers((message) => {
			const markers =
				(message.response.mapMarkers && message.response.mapMarkers.markers) || [];
			const { nextSeen } = diffWatchedListings(markers, new Set([itemId]), new Set());
			for (const key of nextSeen) this.watchSeen.add(key);
			this.sendTeamMessage(
				'Watching "' + itemName + '" — will alert on new listings.',
			);
		});
	}

	unwatchItem(args) {
		const q = (args || "").trim().toLowerCase();
		if (!q) {
			this.sendTeamMessage('Usage: !unwatch "item"');
			return;
		}
		for (const [id, name] of this.watchedItems) {
			if (name.toLowerCase() === q || name.toLowerCase().includes(q)) {
				this.watchedItems.delete(id);
				this.sendTeamMessage("Stopped watching " + name + ".");
				return;
			}
		}
		this.sendTeamMessage('Not watching "' + args + '".');
	}

	listWatched() {
		if (this.watchedItems.size === 0) {
			this.sendTeamMessage("Not watching any items.");
			return;
		}
		this.sendTeamMessage("Watching: " + [...this.watchedItems.values()].join(", "));
	}

	// Per-poll hook (from refreshMapMarkers): announce newly-listed/restocked watched items.
	checkWatchedItems(markers) {
		if (this.watchedItems.size === 0) return;
		const { newListings, nextSeen } = diffWatchedListings(
			markers,
			new Set(this.watchedItems.keys()),
			this.watchSeen,
		);
		this.watchSeen = nextSeen;
		for (const { order, marker } of newListings) {
			const name = this.watchedItems.get(order.itemId);
			this.sendTeamMessage(
				"Watch: " +
					name +
					" listed for " +
					order.costPerItem +
					" " +
					this.getItemNameById(order.currencyId) +
					" in " +
					this.mapCoords(marker),
			);
		}
	}

	// --- Tool Cupboard / upkeep ---
	// Upkeep below this many seconds triggers a team-chat alert from the poll.
	static UPKEEP_THRESHOLD_SECS = 24 * 60 * 60; // 24h
	static UPKEEP_POLL_MS = 10 * 60 * 1000; // 10 min
	static ENTITY_INFO_TIMEOUT_MS = 8000;

	// Promisified getEntityInfo with a timeout so an unreachable entity can't hang the
	// scan. Resolves the payload (or null).
	entityInfoOnce(id) {
		return new Promise((resolve) => {
			let done = false;
			const finish = (payload) => {
				if (done) return;
				done = true;
				resolve(payload);
			};
			const timer = setTimeout(() => finish(null), RustPlusBot.ENTITY_INFO_TIMEOUT_MS);
			try {
				this.rustplus.getEntityInfo(id, (message) => {
					clearTimeout(timer);
					const payload =
						message &&
						message.response &&
						message.response.entityInfo &&
						message.response.entityInfo.payload;
					finish(payload || null);
				});
			} catch (err) {
				clearTimeout(timer);
				finish(null);
			}
		});
	}

	// Read every paired device and keep the ones that are Tool Cupboards (storage
	// monitors with upkeep). Returns [{ id, name, payload }].
	async collectToolCupboards() {
		let devices;
		try {
			devices = await this.botManager.getDevices(this.botId);
		} catch (err) {
			return [];
		}
		const ids = devices ? Object.keys(devices) : [];
		if (ids.length === 0) return [];
		const monitors = await Promise.all(
			ids.map(async (id) => ({
				id,
				name: devices[id],
				payload: await this.entityInfoOnce(id),
			})),
		);
		return monitors.filter((m) => isToolCupboard(m.payload));
	}

	// !upkeep — report upkeep + stock for every paired Tool Cupboard monitor, on demand.
	async upkeepInfo() {
		const tcs = await this.collectToolCupboards();
		if (tcs.length === 0) {
			this.sendTeamMessage(
				'No Tool Cupboard monitor paired. Pair a storage monitor on your TC, then !addDevice "tc" "<id>".',
			);
			return;
		}
		for (const tc of tcs) {
			this.sendTeamMessage(
				tc.name + " - " + upkeepMessage(tc.payload, (iid) => this.getItemNameById(iid)),
			);
		}
	}

	startUpkeepChecker() {
		if (this.upkeepInterval) clearInterval(this.upkeepInterval);
		this.upkeepInterval = setInterval(
			() => this.checkUpkeep(),
			RustPlusBot.UPKEEP_POLL_MS,
		);
	}

	// --- Live Discord status panel ---
	static STATUS_PANEL_MS = 60 * 1000; // refresh cadence

	// Promisify a getX(callback) Rust+ call with a timeout so a hung request can't stall
	// the panel refresh. Resolves the raw message (or null).
	rpRequest(fn) {
		return new Promise((resolve) => {
			let done = false;
			const finish = (v) => {
				if (done) return;
				done = true;
				resolve(v);
			};
			const timer = setTimeout(() => finish(null), RustPlusBot.ENTITY_INFO_TIMEOUT_MS);
			try {
				fn((msg) => {
					clearTimeout(timer);
					finish(msg);
				});
			} catch (err) {
				clearTimeout(timer);
				finish(null);
			}
		});
	}

	startStatusPanel() {
		if (this.statusInterval) clearInterval(this.statusInterval);
		this.statusInterval = setInterval(
			() => this.refreshStatusPanel(),
			RustPlusBot.STATUS_PANEL_MS,
		);
		// First paint a few seconds after connect, once info/team calls can succeed.
		setTimeout(() => this.refreshStatusPanel(), 6000);
	}

	// Gather live server info and push the pinned status embed to the bound channel.
	async refreshStatusPanel() {
		if (!this.discordChannel) return; // only bound bots have a panel
		if (!this.rustplus || !this.rustplus.isConnected()) return;
		try {
			const [infoMsg, timeMsg, teamMsg] = await Promise.all([
				this.rpRequest((cb) => this.rustplus.getInfo(cb)),
				this.rpRequest((cb) => this.rustplus.getTime(cb)),
				this.rpRequest((cb) => this.rustplus.getTeamInfo(cb)),
			]);
			const info = (infoMsg && infoMsg.response && infoMsg.response.info) || {};
			const timeObj = timeMsg && timeMsg.response && timeMsg.response.time;
			const team = teamMsg && teamMsg.response && teamMsg.response.teamInfo;
			const onlineNames = ((team && team.members) || [])
				.filter((m) => m.isOnline)
				.map((m) => m.name);

			const embed = buildStatusEmbed({
				serverName: info.name || this.serverName,
				players: info.players != null ? info.players : null,
				maxPlayers: info.maxPlayers != null ? info.maxPlayers : null,
				queued: info.queuedPlayers != null ? info.queuedPlayers : null,
				timeText: formatRustTime(timeObj && timeObj.time),
				onlineNames,
				events: {
					heli: {
						activeGrid: this.heliMarker ? this.mapCoords(this.heliMarker) : null,
						leftAt: this.heliLeft || null,
						spawnedAt: this.lastHeli || 0,
					},
					cargo: {
						activeGrid: this.cargoMarker ? this.mapCoords(this.cargoMarker) : null,
						leftAt: this.cargoLeft || null,
						spawnedAt: this.lastCargo || 0,
					},
					large: { calledAt: this.lastLarge || null },
					small: { calledAt: this.lastSmall || null },
				},
			});

			this.botManager.updateStatusPanel(this.discordChannel, embed);
		} catch (err) {
			console.log("status panel refresh failed:", err.message);
		}
	}

	// Poll: alert team chat once when a TC's upkeep drops to/below the threshold.
	async checkUpkeep() {
		const tcs = await this.collectToolCupboards();
		if (tcs.length === 0) return;
		const { alerts, nextAlerted } = diffUpkeepAlerts(
			tcs,
			RustPlusBot.UPKEEP_THRESHOLD_SECS,
			this.upkeepAlerted,
			(iid) => this.getItemNameById(iid),
		);
		this.upkeepAlerted = nextAlerted;
		for (const a of alerts) {
			this.sendTeamMessage("LOW UPKEEP " + a.name + " - " + a.message);
		}
	}

	mapEvents() {
		this.rustplus.getMap((message) => {
			this.map = message.response.map;
		});

		this.mapInterval = setInterval(() => {
			this.refreshMapMarkers();
		}, 1000);
	}

	mapCoordsInMap(x, y, mapSize) {
		//Not magic since rust grids always 150x150
		let cellsize = 150.0;
		let col = Math.floor(x / cellsize);
		let row = Math.floor(y / cellsize);

		let letter = "";

		if (col > 25) {
			letter += "A";
		}
		letter += String.fromCharCode(65 + (col % 26));

		let grds = Math.floor(mapSize / cellsize);
		return (letter += grds - 1 - row);
	}

	mapCoordsOutMap(x, y, mapSize) {
		let pos;

		if (y < mapSize * 0.2) {
			pos = "Bottom";
		} else if (y < mapSize * 0.8) {
			pos = "Middle";
		} else {
			pos = "Top";
		}

		if (x < mapSize * 0.2) {
			pos += " Left";
		} else if (x < mapSize * 0.8) {
			pos += " Middle";
		} else {
			pos += " Right";
		}

		return pos;
	}

	mapCoords(marker) {
		let x = parseFloat(marker.x);
		let y = parseFloat(marker.y);
		let mapSize = parseInt(this.serverInfo.mapSize);

		if (0 < y && y < mapSize && 0 < x && x < mapSize) {
			return this.mapCoordsInMap(x, y, mapSize);
		} else {
			return this.mapCoordsOutMap(x, y, mapSize);
		}
	}
}

module.exports = RustPlusBot;
