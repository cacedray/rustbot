// Legacy long forms stay dispatchable (muscle memory, old hints in chat logs)
// but !help only advertises the short ones. !togglegroup also lives here: it's
// the explicit escape hatch when a device and a group share a name (!t/!toggle
// prefer the device).
const { timeLine } = require("./gameClock.js");
const { TokenBucket } = require("../util/tokenBucket.js");

const HIDDEN_FROM_HELP = new Set(["!adddevice", "!groupadd", "!togglegroup"]);

// Commands that reach BattleMetrics. The budget they spend is NOT this team's:
// bm-gateway holds one global token bucket (BM_MAX_RPM, 59/min in prod) shared
// by every bot of every tenant, and its interactive queue drains before the
// background one — so a stranger in one team typing "!tracki 100001",
// "!tracki 100002", ... once a second empties the allowance for the whole
// platform, and every other bot's roster poll queues until it times out. Each
// distinct id is a distinct cache key, so caching does not blunt it.
const BM_COMMANDS = new Set([
	"!track",
	"!tracki",
	"!online",
	"!tgnew",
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
	constructor(rustplus, rustBot, botManager, now = Date.now) {
		this.rustBot = rustBot;
		this.rustplus = rustplus;
		this.botManager = botManager;
		this._now = now;
		// Per bot, not per sender: the sender's name is the only handle chat
		// gives us and it is attacker-chosen, so a per-sender budget would be
		// bypassed by typing under a second name.
		this.bmBudget = new TokenBucket({ ...BM_BUDGET, now });
		this.entityBudget = new TokenBucket({ ...ENTITY_BUDGET, now });
		// Not 0: with an injected clock that starts near zero, 0 reads as "just
		// warned" and swallows the first notice, which is the one that matters.
		this.lastThrottleNotice = -Infinity;
	}

	/**
	 * True when the command may run. Refused commands are answered at most once
	 * per {@link THROTTLE_NOTICE_MS} and otherwise dropped in silence.
	 */
	allow(baseCommand) {
		let budget = null;
		let notice = null;
		if (BM_COMMANDS.has(baseCommand)) {
			budget = this.bmBudget;
			notice = "Slow down - player lookups are rate limited across all servers. Try again shortly.";
		} else if (ENTITY_COMMANDS.has(baseCommand)) {
			budget = this.entityBudget;
			notice = "Slow down - too many device reads. The game server throttles the bot for this.";
		}
		if (!budget || budget.take()) return true;

		const now = this._now();
		if (now - this.lastThrottleNotice >= THROTTLE_NOTICE_MS) {
			this.lastThrottleNotice = now;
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
		this.dispatch(commandMessage, sender);
	}

	// Parse and run a !command. Shared by in-game team chat and bound Discord
	// channels. Responses go through the bot's sendTeamMessage, which is mirrored
	// back to Discord — so a Discord-issued command replies in both places.
	dispatch(commandMessage, sender) {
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
			"!help": (args) => {
				// One line was 363 chars and Rust cuts chat around 128 — everything
				// from !toggle onwards (devices, groups, track groups) was invisible
				// in game. Same split rule as !upkeep's overview.
				for (const line of chunkList(
					"Available commands:",
					Object.keys(commands).filter((c) => !HIDDEN_FROM_HELP.has(c)),
				)) {
					this.rustBot.sendTeamMessage(line);
				}
			},
			"!price": (args) => {
				this.rustBot.calculatePrices(args);
			},
			"!find": (args) => {
				this.rustBot.findItem(args);
			},
			// Selling side of !find: the price to beat, per main currency.
			"!compete": (args) => {
				this.rustBot.competePrices(args);
			},
			"!wipe": (args) => {
				this.rustBot.wipeInfo(args);
			},
			"!watch": (args) => {
				this.rustBot.watchItem(args);
			},
			"!unwatch": (args) => {
				this.rustBot.unwatchItem(args);
			},
			"!watchlist": (args) => {
				this.rustBot.listWatched();
			},
			// Translate <text> to <lang> via DeepL, replied dual-surface (see
			// RustPlusBot.translateMessage for the ASCII-script caveat).
			"!translate": (args, sender) => {
				this.rustBot.translateMessage(args, sender);
			},
			"!upkeep": (args) => {
				this.rustBot.upkeepInfo(args);
			},
			"!heli": (args) => {
				this.rustBot.heliInfo(args);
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
			"!cargo": (args) => {
				this.rustBot.cargoInfo(args);
			},
			"!small": (args) => {
				this.rustBot.smallInfo(args);
			},
			"!large": (args) => {
				this.rustBot.largeInfo(args);
			},
			"!promote": (args) => {
				this.rustBot.promoteToLeader(args);
			},
			// Toggle teammate online/offline + AFK announcements (default off).
			"!teamtimes": (args) => {
				this.rustBot.toggleTeamTimes();
			},
			"!discord": (args) => {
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
		if (!this.allow(baseCommand)) return;
		commands[baseCommand](args.join(" "), sender);
	}

	// convertTime lived here and hardcoded "24 in-game hours = 60 real minutes"
	// (45 at night), ignoring both dayLengthMinutes and timeScale. The real math
	// is in rustplus/gameClock.js now, tested and shared with the dashboard.
}

module.exports = RustCommandHandler;
