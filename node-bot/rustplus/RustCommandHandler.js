// Legacy long forms stay dispatchable (muscle memory, old hints in chat logs)
// but !help only advertises the short ones. !togglegroup also lives here: it's
// the explicit escape hatch when a device and a group share a name (!t/!toggle
// prefer the device).
const { timeLine } = require("./gameClock.js");
const { TokenBucket } = require("../util/tokenBucket.js");
const { gateCommand, helpCommands } = require("./commandAuth.js");

const HIDDEN_FROM_HELP = new Set([
	"!adddevice",
	"!groupadd",
	"!togglegroup",
	"!officer",
	"!unofficer",
]);

// Commands that reach BattleMetrics. The budget they spend is NOT this team's:
// bm-gateway holds one global token bucket (BM_MAX_RPM, 59/min in prod) shared
// by every bot of every tenant, and its interactive queue drains before the
// background one — so a stranger in one team typing "!tracki 100001",
// "!tracki 100002", ... once a second empties the allowance for the whole
// platform, and every other bot's roster poll queues until it times out. Each
// distinct id is a distinct cache key, so caching does not blunt it.
// !tgnew is deliberately NOT here. It was, and it reaches nothing: it reads
// serverInfo and teamInfo and places a group locally. Charging it spent a scarce
// bucket on nothing and refused it with a message about player lookups that was
// simply untrue. !wipe DOES belong here, whatever it looks like from the name:
// it goes through PlayerTracker.wipe, which is a GET /v1/servers/{id}.
const BM_COMMANDS = new Set([
	"!track",
	"!tracki",
	"!online",
	"!tgadd",
	"!wipe",
]);

// Generous for a human, useless as a flood: the burst covers setting up a track
// group in one sitting, and the sustained rate is well under what one bot would
// need to matter against the global ceiling.
const BM_BUDGET = { capacity: 8, refillPerMinute: 10 };

// Commands that spend the Rust+ companion socket's own allowance. That bucket is
// enforced by the GAME SERVER — 25 tokens refilling at 3/s per player, and going
// over drops requests and closes the socket, with reconnect loops reported to
// extend the throttle for tens of minutes. Spending it does not degrade the
// service, it disconnects the bot. The bot already idles at roughly half of it.
const ENTITY_COMMANDS = new Set([
	"!upkeep",
	"!t",
	"!toggle",
	"!toggleh",
	"!togglegroup",
	"!devices",
	"!add",
	"!adddevice",
]);

// Deliberately loose: flipping switches is the product, and a base with a dozen
// doors is a normal evening. This is a ceiling on floods, not a pacing device.
const ENTITY_BUDGET = { capacity: 15, refillPerMinute: 30 };

// !translate bills a DeepL key that is ONE account for the whole process, i.e.
// for every tenant. The free Developer tier is a 1M-character LIFETIME cap, not
// a monthly one, so there is no "next month" to wait for: a stranger in one
// team typing junk at one line a second burns the allowance for everybody,
// permanently, in under three hours. Two buckets, both per bot — the first
// brakes the flood, the second bounds what one bot can cost in a day.
// The daily bucket's CAPACITY is a burst allowance on top of the sustained
// rate, so a bot can serve at most capacity + one day's refill in a day: ~120
// calls of at most 200 characters, or roughly 24k characters. Against DeepL's
// 1M lifetime that is weeks per bot rather than the under-three-hours one
// hostile player needed.
const TRANSLATE_BURST = { capacity: 5, refillPerMinute: 5 };
const TRANSLATE_DAILY = { capacity: 20, refillPerMinute: 100 / (24 * 60) };

// The "slow down" reply costs 2 Rust+ tokens to send, so answering every refused
// command would be the same amplification wearing a different hat. Say it once,
// then go quiet until the sender has had time to read it.
const THROTTLE_NOTICE_MS = 30_000;

// Join items into "<prefix> a, b, c" lines that stay under Rust's ~128-char chat
// truncation, continuing on further lines instead of being cut off. Only the
// first line carries the prefix — the rest are plain continuations, so a long
// list costs as few messages as possible (every send is 2 API tokens).
function chunkList(prefix, items, maxLen = 120) {
	const lines = [];
	let line = prefix;
	let filled = false; // has anything been appended to `line` yet?
	for (const item of items) {
		const glue = filled ? ", " : line ? " " : "";
		if (line.length + glue.length + item.length <= maxLen) {
			line += glue + item;
		} else {
			lines.push(line);
			line = item;
		}
		filled = true;
	}
	if (filled) lines.push(line);
	return lines;
}

class RustCommandHandler {
	/**
	 * One set of budgets for the LIFE OF THE BOT, not the life of a socket.
	 *
	 * The handler is rebuilt on every reconnect (it closes over the socket), so
	 * budgets constructed in here reset every time the connection drops. That
	 * defeated the entity budget completely: emptying the game server's token
	 * bucket is what MAKES the server drop the socket, so the flood earned
	 * itself a fresh allowance. RustPlusBot owns these and hands them back in.
	 */
	static newBudgets(now = Date.now) {
		return {
			bm: new TokenBucket({ ...BM_BUDGET, now }),
			entity: new TokenBucket({ ...ENTITY_BUDGET, now }),
			translateBurst: new TokenBucket({ ...TRANSLATE_BURST, now }),
			translateDaily: new TokenBucket({ ...TRANSLATE_DAILY, now }),
			// Not 0: with an injected clock that starts near zero, 0 reads as
			// "just warned" and swallows the first notice, the one that matters.
			lastThrottleNotice: -Infinity,
			// Same idea for the role gate's refusal lines: each one costs 2 Rust+
			// tokens to send, so a spammed refused command must not answer itself
			// into an amplifier.
			lastAuthNotice: -Infinity,
		};
	}

	constructor(rustplus, rustBot, botManager, now = Date.now, budgets = null) {
		this.rustBot = rustBot;
		this.rustplus = rustplus;
		this.botManager = botManager;
		this._now = now;
		// Per bot, not per sender: the sender's name is the only handle chat
		// gives us and it is attacker-chosen, so a per-sender budget would be
		// bypassed by typing under a second name.
		this.budgets = budgets || RustCommandHandler.newBudgets(now);
	}

	/**
	 * True when the command may run. Refused commands are answered at most once
	 * per {@link THROTTLE_NOTICE_MS} and otherwise dropped in silence.
	 */
	allow(baseCommand) {
		let allowed = true;
		let notice = null;
		const budgets = this.budgets;
		if (BM_COMMANDS.has(baseCommand)) {
			allowed = budgets.bm.take();
			notice = "Slow down - player lookups are rate limited across all servers. Try again shortly.";
		} else if (ENTITY_COMMANDS.has(baseCommand)) {
			allowed = budgets.entity.take();
			notice = "Slow down - too many device reads. The game server throttles the bot for this.";
		} else if (baseCommand === "!translate") {
			// Burst FIRST, on purpose. Spending the daily allowance on requests
			// that the burst limit was going to refuse anyway would let a flood
			// kill translation for the team for a whole day without a single
			// translation being served.
			allowed = budgets.translateBurst.take() && budgets.translateDaily.take();
			notice = "Translation is rate limited on this bot. Try again in a minute.";
		}
		if (allowed) return true;

		const now = this._now();
		if (now - budgets.lastThrottleNotice >= THROTTLE_NOTICE_MS) {
			budgets.lastThrottleNotice = now;
			this.rustBot.log.warn(`command budget empty, refusing ${baseCommand}`);
			this.rustBot.sendTeamMessage(notice);
		}
		return false;
	}

	handleTeamMessage(message, discordChannel) {
		const teamMessage = message.broadcast.teamMessage.message;
		const commandMessage = teamMessage.message;
		const sender = teamMessage.name;
		// The bot logs in with the owner's Steam account, so the bot's own lines AND the
		// owner's typed messages share this steamId — it can't tell them apart. Decide by
		// matching the exact line against what the bot just sent (see RustPlusBot).
		const fromBotAccount =
			String(teamMessage.steamId) === String(this.rustBot.playerId);
		this.rustBot.log.info(
			`team chat <- ${sender} (${teamMessage.steamId}):`,
			JSON.stringify(commandMessage),
		);
		// Classify ONCE (consume() is one-shot) — the result drives both the
		// admin chat log and the Discord mirror, and runs for unbound bots too
		// so their transcript still gets correctly-labelled rows.
		let echo = null;
		if (fromBotAccount && this.rustBot.consumeRelayedEcho(commandMessage)) {
			// A line we relayed from Discord (or a replyDual game half) echoing
			// back — already logged/mirrored at its source.
			echo = "relay";
		} else if (fromBotAccount && this.rustBot.consumeBotEcho(commandMessage)) {
			// The bot's own reply / event alert — logged at send time.
			echo = "bot";
		}
		if (!echo) {
			// A real player typed it — including the bot's owner, who keeps their name.
			this.botManager.logChat(this.rustBot.botId, {
				kind: "player",
				sender,
				steamId: String(teamMessage.steamId),
				message: commandMessage,
			});
		}
		if (discordChannel) {
			if (echo === "relay") {
				// Don't mirror it to Discord again (would loop as "<user>: <text>").
			} else if (echo === "bot") {
				// Mirrored plain (no "BOT:" label) — Discord already shows it under
				// the bot's author name. The botSends history is what keeps this from
				// being mistaken for the owner typing: only exact lines the bot just
				// sent match here.
				this.botManager.sendMessageToBoundChannels(
					discordChannel,
					commandMessage,
				);
			} else {
				this.botManager.sendMessageToBoundChannels(
					discordChannel,
					`${sender}: ${commandMessage}`,
				);
			}
		}
		// An echo is the bot's OWN output coming back off the server, or a line
		// it relayed from Discord — both already handled at their source. Running
		// it as a command means attacker-chosen text can make the bot execute
		// something nobody typed: get the bot to say a string beginning with "!"
		// (a shop item name in a !price answer, a tracked player's name) and the
		// echo of that answer is dispatched as a command. The bot's own output is
		// never a command source.
		if (echo) return;
		// The steamId is the sender's real identity (the game server stamps it) —
		// it feeds the role gate; the display name is attacker-chosen and never
		// authorizes anything.
		this.dispatch(commandMessage, sender, {
			origin: "game",
			steamId: String(teamMessage.steamId),
		});
	}

	// Parse and run a !command. Shared by in-game team chat, bound Discord
	// channels and the dashboard's web chat. Responses go through the bot's
	// sendTeamMessage, which is mirrored back to Discord — so a Discord-issued
	// command replies in both places. `identity` is {origin, steamId?, discordId?}
	// and drives the role gate (commandAuth.js); an absent identity is treated
	// like web chat: ordinary commands ungated, grant commands refused.
	dispatch(commandMessage, sender, identity) {
		const parts = commandMessage.split(/\s+/);

		const baseCommand = parts[0].toLowerCase();
		const args = parts.slice(1);

		// Built ONCE per handler instance: this ~40-entry closure table used to
		// be constructed for every team-chat line, command or not. Handlers that
		// need the message's sender take it as a second parameter instead of
		// capturing it.
		const commands = this.commands ?? (this.commands = {
			"!pop": (args) => {
				this.rustplus.getInfo((message) => {
					this.rustBot.sendTeamMessage(
						"Currently " +
							message.response.info.players +
							" out of " +
							message.response.info.maxPlayers +
							" playing.",
					);
				});
			},
			"!time": (args) => {
				this.rustplus.getTime((message) => {
					const t = message && message.response && message.response.time;
					// This sample is as good as any other — teach the curve too.
					if (t && this.rustBot.noteGameTime) {
						this.rustBot.gameTime = this.rustBot.noteGameTime(t);
					}
					this.rustBot.sendTeamMessage(
						"The current Time is: " + timeLine(t, this.rustBot.clockCurve),
					);
				});
			},
			"!help": (args, sender, identity) => {
				// One line was 363 chars and Rust cuts chat around 128 — everything
				// from !toggle onwards (devices, groups, track groups) was invisible
				// in game. Same split rule as !upkeep's overview.
				// Filtered per sender: a Guest sees only what they may run, and the
				// grant commands appear only for whoever could actually grant.
				for (const line of chunkList(
					"Available commands:",
					helpCommands(
						Object.keys(commands).filter((c) => !HIDDEN_FROM_HELP.has(c)),
						identity,
						this.rustBot.auth,
					),
				)) {
					this.rustBot.sendTeamMessage(line);
				}
			},
			"!wipe": (args) => {
				this.rustBot.wipeInfo(args);
			},
			// Translate <text> to <lang> via DeepL, replied dual-surface (see
			// RustPlusBot.translateMessage for the ASCII-script caveat).
			"!translate": (args, sender) => {
				this.rustBot.translateMessage(args, sender);
			},
			"!upkeep": (args) => {
				this.rustBot.upkeepInfo(args);
			},
			"!track": (args) => {
				this.rustBot.trackPlayer(args);
			},
			"!tracki": (args) => {
				this.rustBot.trackPlayerById(args);
			},
			"!untrack": (args) => {
				this.rustBot.untrackPlayer(args);
			},
			"!tracklist": (args) => {
				this.rustBot.listTracked();
			},
			// Is a tracked player (flat list or track-group member) on right now?
			"!online": (args) => {
				this.rustBot.trackedOnline(args);
			},
			// Track groups — the dashboard's "tracked teams", managed from chat.
			// !tgnew places at the SENDER's position (or a named grid cell).
			"!tgnew": (args, sender) => {
				this.rustBot.createTrackGroup(args, sender);
			},
			"!tgadd": (args) => {
				this.rustBot.addTrackGroupMember(args);
			},
			"!tgremove": (args) => {
				this.rustBot.removeTrackGroupMember(args);
			},
			"!tgdelete": (args) => {
				this.rustBot.deleteTrackGroup(args);
			},
			"!tgroups": (args) => {
				this.rustBot.listTrackGroups();
			},
			// !t / !toggle flip a device OR a group — whatever the name matches
			// (device wins a tie; !togglegroup stays as the explicit group form).
			"!t": (args) => {
				this.rustBot.toggleAny(args);
			},
			"!toggle": (args) => {
				this.rustBot.toggleAny(args);
			},
			"!toggleh": (args) => {
				this.rustBot.toggleHDeviceDirect(args);
			},
			"!add": (args) => {
				this.rustBot.addDevice(args);
			},
			"!adddevice": (args) => {
				this.rustBot.addDevice(args);
			},
			"!remove": (args) => {
				this.rustBot.removeDeviceByName(args);
			},
			"!devices": (args) => {
				this.rustBot.listDevices();
			},
			"!newgroup": (args) => {
				this.rustBot.createDeviceGroup(args);
			},
			"!gadd": (args) => {
				this.rustBot.addDeviceToGroup(args);
			},
			"!groupadd": (args) => {
				this.rustBot.addDeviceToGroup(args);
			},
			"!gremove": (args) => {
				this.rustBot.removeDeviceFromGroup(args);
			},
			"!gdelete": (args) => {
				this.rustBot.deleteDeviceGroup(args);
			},
			"!togglegroup": (args) => {
				this.rustBot.toggleDeviceGroup(args);
			},
			"!groups": (args) => {
				this.rustBot.listDeviceGroups();
			},
			"!promote": (args) => {
				this.rustBot.promoteToLeader(args);
			},
			// Command authority (rustplus/authCommands.js). The role gate below
			// already refused these for anyone who may not grant, so the handlers
			// only parse, match the teammate and persist.
			"!trust": (args) => {
				this.rustBot.trustCommand(args, true);
			},
			"!untrust": (args) => {
				this.rustBot.trustCommand(args, false);
			},
			"!admin": (args) => {
				this.rustBot.officerCommand(args, true);
			},
			"!unadmin": (args) => {
				this.rustBot.officerCommand(args, false);
			},
			"!officer": (args) => {
				this.rustBot.officerCommand(args, true);
			},
			"!unofficer": (args) => {
				this.rustBot.officerCommand(args, false);
			},
			"!auth": (args) => {
				this.rustBot.wipeAuthCommand(args, true);
			},
			"!unauth": (args) => {
				this.rustBot.wipeAuthCommand(args, false);
			},
			"!bypassauth": (args) => {
				this.rustBot.bypassAuthCommand(true);
			},
			"!unbypassauth": (args) => {
				this.rustBot.bypassAuthCommand(false);
			},
			// Toggle teammate online/offline + AFK announcements (default off).
			"!teamtimes": (args) => {
				this.rustBot.toggleTeamTimes();
			},
			"!discord": (args) => {
				// The bind key IS the server name — before it has arrived
				// (first getInfo pending) the pasted command would bind nothing.
				if (!this.rustBot.serverName) {
					this.rustBot.sendTeamMessage(
						"Still waiting for the server's name - try !discord again in a minute.",
					);
					return;
				}
				// Two messages: a short explainer, then the exact command to
				// copy-paste into the target Discord channel to bind it. One
				// server per channel — binding elsewhere keeps them separate.
				this.rustBot.sendTeamMessage(
					"Mirror this chat to Discord: open the channel you want and paste the next line (one server per channel).",
				);
				this.rustBot.sendTeamMessage(`!bind ${this.rustBot.serverName}`);
			},
		});

		if (!commands[baseCommand]) return;
		// Role gate FIRST — a refused command must not spend a budget, and a
		// grant command must never run for the wrong identity (commandAuth.js).
		const verdict = gateCommand(baseCommand, identity, this.rustBot.auth);
		if (!verdict.allowed) {
			this.refuse(baseCommand, verdict.reply);
			return;
		}
		// Before the budgets: a shelved command reaches nothing, so charging it
		// against the BM or entity allowance would spend a scarce bucket on a
		// request that is never made.
		if (!this.allow(baseCommand)) return;
		commands[baseCommand](args.join(" "), sender, identity);
	}

	// Answer a role-gate refusal at most once per THROTTLE_NOTICE_MS — the reply
	// itself costs 2 Rust+ tokens, so a spammed refused command must not turn
	// the gate into a chat-send amplifier. Same shape as allow()'s notice.
	refuse(baseCommand, reply) {
		if (!reply) return;
		const now = this._now();
		if (now - this.budgets.lastAuthNotice < THROTTLE_NOTICE_MS) return;
		this.budgets.lastAuthNotice = now;
		this.rustBot.log.info(`role gate refused ${baseCommand}`);
		this.rustBot.sendTeamMessage(reply);
	}

	// convertTime lived here and hardcoded "24 in-game hours = 60 real minutes"
	// (45 at night), ignoring both dayLengthMinutes and timeScale. The real math
	// is in rustplus/gameClock.js now, tested and shared with the dashboard.
}

module.exports = RustCommandHandler;
