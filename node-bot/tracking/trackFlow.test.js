const { test } = require("node:test");
const assert = require("node:assert/strict");

// End-to-end wiring test for the exact path a Discord (or in-game) "!track Тазалаг"
// travels: RustCommandHandler.dispatch → rustBot.trackPlayer → PlayerTracker.track →
// resolveByName (BM search + per-server stats: online / hours / last-seen) → replyDual.
// Only the two real edges are stubbed — the bm-gateway client and the rustplus/Discord
// sinks — everything between runs production code. Skips if deps absent.

let RustPlusBot, RustCommandHandler, PlayerTracker, RecentMessages;
let depsOk = true;
try {
	RustPlusBot = require("../rustplus/RustPlusBot.js");
	RustCommandHandler = require("../rustplus/RustCommandHandler.js");
	PlayerTracker = require("./PlayerTracker.js");
	({ RecentMessages } = require("../rustplus/recentMessages.js"));
	process.env.BM_GATEWAY_URL = "http://gateway.test"; // read by PlayerTracker ctor; client is stubbed
} catch {
	depsOk = false; // node_modules not installed — nothing to test here
}
const skip = depsOk ? false : "deps not installed (run npm install)";

const SERVER_IP = "1.2.3.4";
const DAY = 86400000;

const ok = (body) => ({ ok: true, status: 200, body });

// Fake bm-gateway client from a scenario:
// { search:[{id,name}], players:{ id:{name,online,hours,daysAgo} } }.
// hours -> per-server timePlayed (seconds); daysAgo -> lastSeen relative to now.
function makeFakeBm(scenario) {
	return {
		get: async (path, params) => {
			if (path === "/v1/servers/search")
				return ok({
					data: [{ id: "S1", attributes: { ip: SERVER_IP, status: "online" } }],
				});
			if (path === "/v1/players/search")
				return ok({
					data: scenario.search.map((p) => ({ id: p.id, attributes: { name: p.name } })),
				});
			const m = path.match(/^\/v1\/players\/(\d+)$/);
			if (m) {
				const p = scenario.players[m[1]] || {};
				const lastSeen =
					p.daysAgo != null ? new Date(Date.now() - p.daysAgo * DAY).toISOString() : undefined;
				return ok({
					data: { id: m[1], attributes: { name: p.name } },
					included: [
						{
							type: "server",
							id: "S1",
							meta: { online: !!p.online, timePlayed: (p.hours || 0) * 3600, lastSeen },
						},
					],
				});
			}
			throw new Error("unexpected GET " + path);
		},
		post: async () => ok({ data: [] }),
	};
}

// A RustPlusBot stand-in using the *real* replyDual / echo helpers but capturing outgoing
// game-chat and Discord messages instead of hitting sockets.
function makeBot(captures, bmClient) {
	const bot = {
		server: SERVER_IP,
		botId: "bot-1",
		discordChannel: "chan-1",
		playerId: "BOT_STEAM",
		log: { info() {}, warn() {}, error() {} },
		relaySends: new RecentMessages(20),
		botSends: new RecentMessages(50),
		outboundSent: new Map(),
		rustplus: {
			sendTeamMessage: (text) => captures.game.push(text),
			websocket: {}, // _sendRaw's connected-check needs a live-looking socket
			isConnected: () => true,
		},
		botManager: {
			sendMessageToBoundChannels: (_c, msg) => captures.discord.push(msg),
			getTrackedPlayers: async () => "",
			saveTrackedPlayers: () => captures.persisted++,
			logChat: () => {}, // admin chat-log rows aren't under test here
		},
	};
	bot.replyDual = RustPlusBot.prototype.replyDual;
	bot._sendRaw = RustPlusBot.prototype._sendRaw;
	bot.consumeRelayedEcho = RustPlusBot.prototype.consumeRelayedEcho;
	bot.consumeBotEcho = RustPlusBot.prototype.consumeBotEcho;
	bot.playerTracker = new PlayerTracker(bot, bmClient);
	bot.trackPlayer = function (args) {
		this._pending = this.playerTracker.track(args);
	};
	return bot;
}

// Drive the shared entry point and wait for the async tracker work to finish.
async function runTrack(scenario, arg = "Тазалаг") {
	const captures = { game: [], discord: [], persisted: 0 };
	const bot = makeBot(captures, makeFakeBm(scenario));
	const handler = new RustCommandHandler(bot.rustplus, bot, bot.botManager);
	await bot.playerTracker.resolveServer();
	handler.dispatch(`!track ${arg}`, "someDiscordUser");
	await bot._pending;
	return { bot, captures, handler };
}

test("auto-tracks the ONLINE duplicate and replies on both surfaces", { skip }, async () => {
	const { bot, captures, handler } = await runTrack({
		search: [
			{ id: "1197645374", name: "Тазалаг" },
			{ id: "1171882727", name: "Тазалаг" },
		],
		players: {
			1197645374: { name: "Тазалаг", online: true, hours: 40, daysAgo: 1 },
			1171882727: { name: "Тазалаг", online: false, hours: 3, daysAgo: 2 },
		},
	});

	// The online, recent duplicate is picked; the offline one is not.
	assert.equal(bot.playerTracker.tracked.has("1197645374"), true);
	assert.equal(bot.playerTracker.tracked.has("1171882727"), false);
	assert.ok(captures.persisted >= 1);

	// In-game: ASCII-sanitized (Cyrillic run -> "?"), no raw Unicode leaks.
	const game = captures.game.at(-1);
	assert.match(game, /^Now tracking \? \(currently online\)\.$/);
	assert.doesNotMatch(game, /[^\x20-\x7E]/);

	// Discord: the real Unicode name, plain (no label — Discord shows the bot as author).
	assert.equal(captures.discord.at(-1), "Now tracking Тазалаг (currently online).");

	// The game line is registered so its echo is dropped from the mirror (no double post).
	const before = captures.discord.length;
	handler.handleTeamMessage(
		{ broadcast: { teamMessage: { message: { message: game, name: "owner", steamId: bot.playerId } } } },
		bot.discordChannel,
	);
	assert.equal(captures.discord.length, before, "echo must not re-post to Discord");
});

test("ambiguous offline matches: ranked by hours, nothing auto-tracked", { skip }, async () => {
	const { bot, captures } = await runTrack({
		search: [
			{ id: "100", name: "Тазалаг" },
			{ id: "200", name: "Тазалаг" },
		],
		players: {
			100: { name: "Тазалаг", online: false, hours: 3, daysAgo: 5 },
			200: { name: "Тазалаг", online: false, hours: 40, daysAgo: 4 },
		},
	});

	assert.equal(bot.playerTracker.tracked.size, 0);
	const discord = captures.discord.at(-1);
	// Richer Discord list with hours + recency; the 40h player ranks above the 3h one.
	assert.match(discord, /^Multiple recent players match/);
	assert.match(discord, /40h here, last seen 4d ago \(id 200\)/);
	assert.match(discord, /3h here, last seen 5d ago \(id 100\)/);
	assert.ok(discord.indexOf("id 200") < discord.indexOf("id 100"), "higher hours listed first");
});

test("resolveServer falls back to name+seed when connect-IP != BM-listed IP (proxied)", { skip }, async () => {
	// Rustoria-style: the bot connects to a companion/proxy IP that BattleMetrics doesn't
	// list, so the IP search finds nothing. The name search returns the real server plus a
	// same-named decoy in another region — map seed+size from Rust+ getInfo picks the right one.
	const PROXY_IP = "108.61.205.238";
	const fake = {
		get: async (path, params) => {
			if (path !== "/v1/servers/search") throw new Error("unexpected GET " + path);
			if (params.q === PROXY_IP)
				// IP search: only unrelated junk, none at the proxy IP -> no exact-IP match.
				return ok({ data: [{ id: "X", attributes: { ip: "9.9.9.9", status: "online", name: "Unrelated" } }] });
			return ok({
				data: [
					{ id: "WRONG", attributes: { ip: "208.103.169.220", port: 28010, status: "online", name: "Rustoria.co - US Medium Premium", details: { rust_world_seed: 111, rust_world_size: 4250 } } },
					{ id: "RIGHT", attributes: { ip: "208.103.169.113", port: 28010, status: "online", name: "Rustoria.co - US Medium Premium", details: { rust_world_seed: 69262, rust_world_size: 4250 } } },
				],
			});
		},
		post: async () => ok({ data: [] }),
	};
	const bot = {
		server: PROXY_IP,
		serverName: "Rustoria.co - US Medium Premium",
		serverInfo: { name: "Rustoria.co - US Medium Premium", seed: 69262, mapSize: 4250 },
	};
	const tracker = new PlayerTracker(bot, fake);
	await tracker.resolveServer();
	assert.equal(tracker.bmServerId, "RIGHT", "seed+size must disambiguate same-named servers");
});

test("poll: one roster read announces joins/leaves; first read after a gap seeds silently", { skip }, async () => {
	let roster = ["1"]; // Alice online, Bob gone
	let calls = 0;
	const fake = {
		get: async (path) => {
			calls++;
			assert.equal(path, "/v1/servers/S1/roster", "poll must hit the roster endpoint only");
			return ok({
				data: { id: "S1", type: "server" },
				included: roster.map((id) => ({ type: "player", id })),
			});
		},
		post: async () => ok({ data: [] }),
	};
	const captures = { game: [], discord: [], persisted: 0 };
	const bot = makeBot(captures, fake);
	const tracker = bot.playerTracker;
	tracker.bmServerId = "S1";
	tracker.serverResolved = true;
	tracker.tracked.set("1", { name: "Alice", online: false });
	tracker.tracked.set("2", { name: "Bob", online: true });

	// Unseeded (e.g. loaded during a BM outage): adopt states, announce nothing.
	tracker.stateSeeded = false;
	await tracker.poll();
	assert.equal(captures.game.length, 0, "seed pass must not announce");
	assert.equal(tracker.tracked.get("1").online, true);
	assert.equal(tracker.tracked.get("2").online, false);

	// Seeded: a roster change announces exactly the transitions, in one API call.
	const before = calls;
	roster = ["2"]; // Alice left, Bob joined
	await tracker.poll();
	assert.equal(calls - before, 1, "one poll pass = one gateway call");
	assert.deepEqual(captures.game, ["Alice left the server.", "Bob joined the server."]);

	// While blocked, poll makes no calls at all.
	tracker.bmBlockedUntil = Date.now() + 60000;
	const blockedBefore = calls;
	await tracker.poll();
	assert.equal(calls, blockedBefore, "no gateway calls during backoff");
});

test("gateway 503 blocked answer sets the local quiet window and the reply explains it", { skip }, async () => {
	const bannedUntil = Date.now() + 30 * 60 * 1000;
	const fake = {
		get: async (path) => {
			if (path === "/v1/servers/S1/roster")
				return {
					ok: false,
					status: 503,
					body: { blocked: true, kind: "ip-ban", until: bannedUntil, detail: "Cloudflare IP ban" },
				};
			throw new Error("unexpected GET " + path);
		},
		post: async () => ok({ data: [] }),
	};
	const captures = { game: [], discord: [], persisted: 0 };
	const bot = makeBot(captures, fake);
	const tracker = bot.playerTracker;
	tracker.bmServerId = "S1";
	tracker.serverResolved = true;
	tracker.tracked.set("1", { name: "Alice", online: false });
	tracker.stateSeeded = true;

	await tracker.poll(); // hits the 503 -> adopts the gateway's until
	assert.equal(tracker.bmBlocked(), true);
	assert.equal(tracker.bmBlockedUntil, bannedUntil);
	assert.equal(tracker.bmBlockKind, "ip-ban");
	assert.equal(captures.game.length, 0, "no transitions fabricated while blocked");

	// !track while blocked: resolvePlayer short-circuits and the reply explains.
	await tracker.track("Alice");
	assert.match(captures.game.at(-1), /BattleMetrics is blocking requests from this host/);
});

test("stale: name matches but nobody seen here in 30 days -> not tracked", { skip }, async () => {
	const { bot, captures } = await runTrack({
		search: [{ id: "900", name: "Тазалаг" }],
		players: { 900: { name: "Тазалаг", online: false, hours: 12, daysAgo: 60 } },
	});

	assert.equal(bot.playerTracker.tracked.size, 0);
	// In-game sanitized, Discord keeps the real name, and it explains the 30-day cutoff.
	assert.equal(
		captures.discord.at(-1),
		"Closest match Тазалаг hasn't played here in the last 30 days - not tracking.",
	);
	assert.match(captures.game.at(-1), /hasn't played here in the last 30 days/);
});
