const { test } = require("node:test");
const assert = require("node:assert/strict");

// End-to-end wiring test for the exact path a Discord (or in-game) "!track <name>" /
// "!tracki <id>" travels: RustCommandHandler.dispatch → rustBot.trackPlayer(ById) →
// PlayerTracker → roster read → replyDual. Only the two real edges are stubbed — the
// bm-gateway client and the rustplus/Discord sinks — everything between runs production
// code. Skips if deps absent.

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
const ok = (body) => ({ ok: true, status: 200, body });

// Fake bm-gateway client. state = { roster: {id:name}, players: {id:{name}}, calls }.
// The tracker only ever hits: server search (resolve), the roster, and — for an
// OFFLINE !tracki — GET /players/{id}. Every call is counted so the tests can prove
// the "0 BM calls when online / warm" contract.
function makeFakeBm(state) {
	state.calls = { search: 0, roster: 0, profile: 0 };
	return {
		get: async (path) => {
			if (path === "/v1/servers/search") {
				state.calls.search++;
				return ok({
					data: [{ id: "S1", attributes: { ip: SERVER_IP, status: "online", name: "Test Server" } }],
				});
			}
			if (path === "/v1/servers/S1/roster") {
				state.calls.roster++;
				return ok({
					data: { id: "S1", type: "server" },
					included: Object.entries(state.roster || {}).map(([id, name]) => ({
						type: "player",
						id,
						attributes: { name },
					})),
				});
			}
			const m = path.match(/^\/v1\/players\/(\d+)$/);
			if (m) {
				state.calls.profile++;
				const p = (state.players || {})[m[1]];
				if (!p) return { ok: false, status: 404, body: { error: "notfound" } };
				return ok({ data: { id: m[1], attributes: { name: p.name } } });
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
	bot.trackPlayerById = function (args) {
		this._pending = this.playerTracker.trackById(args);
	};
	return bot;
}

// Drive the shared entry point (server already resolved) and await the async work.
async function run(state, command) {
	const captures = { game: [], discord: [], persisted: 0 };
	const bot = makeBot(captures, makeFakeBm(state));
	const handler = new RustCommandHandler(bot.rustplus, bot, bot.botManager);
	await bot.playerTracker.resolveServer();
	handler.dispatch(command, "someDiscordUser");
	await bot._pending;
	return { bot, captures, handler, state };
}

test("!track binds the ONLINE match and replies on both surfaces (0 profile calls)", { skip }, async () => {
	const { bot, captures, handler, state } = await run(
		{ roster: { 1197645374: "Тазалаг", 555: "SomeoneElse" } },
		"!track Тазалаг",
	);

	assert.equal(bot.playerTracker.tracked.has("1197645374"), true);
	assert.equal(bot.playerTracker.tracked.get("1197645374").trackedName, "Тазалаг");
	assert.ok(captures.persisted >= 1);
	// One roster read, NO per-player profile calls.
	assert.equal(state.calls.roster, 1);
	assert.equal(state.calls.profile, 0);

	// In-game: ASCII-sanitized (Cyrillic run -> "?"), no raw Unicode leaks.
	const game = captures.game.at(-1);
	assert.match(game, /^Now tracking \? \(1197645374\), currently online\.$/);
	assert.doesNotMatch(game, /[^\x20-\x7E]/);

	// Discord: the real Unicode name, plain (no label — Discord shows the bot as author).
	assert.equal(captures.discord.at(-1), "Now tracking Тазалаг (1197645374), currently online.");

	// The game line is registered so its echo is dropped from the mirror (no double post).
	const before = captures.discord.length;
	handler.handleTeamMessage(
		{ broadcast: { teamMessage: { message: { message: game, name: "owner", steamId: bot.playerId } } } },
		bot.discordChannel,
	);
	assert.equal(captures.discord.length, before, "echo must not re-post to Discord");
});

test("!track with two online same-named players: nothing tracked, lists ids for !tracki", { skip }, async () => {
	const { bot, captures } = await run(
		{ roster: { 100: "Peter", 200: "Peter" } },
		"!track peter",
	);
	assert.equal(bot.playerTracker.tracked.size, 0);
	const discord = captures.discord.at(-1);
	assert.match(discord, /^Multiple players online match/);
	assert.match(discord, /Peter \(100\)/);
	assert.match(discord, /Peter \(200\)/);
	assert.match(discord, /!tracki/);
});

test("!track when nobody online matches points at !tracki", { skip }, async () => {
	const { bot, captures } = await run({ roster: { 1: "Alice" } }, "!track peter");
	assert.equal(bot.playerTracker.tracked.size, 0);
	assert.match(captures.game.at(-1), /No online player matching "peter"/);
	assert.match(captures.game.at(-1), /!tracki/);
});

test("!tracki for an ONLINE id: roster hit, name from roster, 0 profile calls", { skip }, async () => {
	const { bot, captures, state } = await run(
		{ roster: { 987654321: "OnlineGuy" } },
		"!tracki 987654321",
	);
	assert.equal(bot.playerTracker.tracked.has("987654321"), true);
	assert.equal(bot.playerTracker.tracked.get("987654321").trackedName, "OnlineGuy");
	assert.equal(state.calls.roster, 1);
	assert.equal(state.calls.profile, 0, "online id must not cost a profile call");
	assert.match(captures.game.at(-1), /Now tracking OnlineGuy \(987654321\), currently online\./);
});

test("!tracki for an OFFLINE id: roster miss -> one profile call for the name", { skip }, async () => {
	const { bot, captures, state } = await run(
		{ roster: {}, players: { 111222333: { name: "OfflineGuy" } } },
		"!tracki 111222333",
	);
	assert.equal(bot.playerTracker.tracked.has("111222333"), true);
	assert.equal(bot.playerTracker.tracked.get("111222333").online, false);
	assert.equal(state.calls.roster, 1);
	assert.equal(state.calls.profile, 1);
	assert.match(captures.game.at(-1), /Now tracking OfflineGuy \(111222333\), currently offline\./);
});

test("!tracki rejects a non-numeric id without any BM call", { skip }, async () => {
	const { captures, state } = await run({ roster: {} }, "!tracki notanid");
	assert.equal(state.calls.roster, 0);
	assert.equal(state.calls.profile, 0);
	assert.match(captures.game.at(-1), /Usage: !tracki/);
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

test("resolveServer: same IP, several worlds — seed+size picks OUR server", { skip }, async () => {
	// The live 2026-07-30 miss: Facepunch runs many servers on one IP, and BM's
	// search order is not stable, so "first online with this IP" bound the
	// neighbouring 3750 world instead of our 4500 one. That mis-binding polls
	// the wrong roster AND (before the guard) drew the wrong node heatmap.
	const IP = "40.160.19.218";
	const fake = {
		get: async (path, params) => {
			if (path !== "/v1/servers/search") throw new Error("unexpected GET " + path);
			assert.equal(params.q, IP);
			return ok({
				data: [
					// Listed FIRST and online — what the old code would have taken.
					{ id: "SMALL1", attributes: { ip: IP, port: 28020, status: "online", name: "[US East] Facepunch Premium Small 1", details: { rust_world_seed: 366323230, rust_world_size: 3750 } } },
					{ id: "PREMIUM2", attributes: { ip: IP, port: 28015, status: "online", name: "[US East] Facepunch Premium 2", details: { rust_world_seed: 764813198, rust_world_size: 4500 } } },
				],
			});
		},
		post: async () => ok({ data: [] }),
	};
	const bot = {
		server: IP,
		serverName: "[US East] Facepunch Premium 2",
		serverInfo: { name: "[US East] Facepunch Premium 2", seed: 764813198, mapSize: 4500 },
	};
	const tracker = new PlayerTracker(bot, fake);
	await tracker.resolveServer();
	assert.equal(tracker.bmServerId, "PREMIUM2", "our world must win over list order");
});

test("resolveServer: no world info yet — still resolves (old online-first behavior)", { skip }, async () => {
	const IP = "1.2.3.4";
	const fake = {
		get: async () =>
			ok({
				data: [
					{ id: "DEAD", attributes: { ip: IP, status: "dead", name: "a" } },
					{ id: "LIVE", attributes: { ip: IP, status: "online", name: "b" } },
				],
			}),
		post: async () => ok({ data: [] }),
	};
	const tracker = new PlayerTracker({ server: IP, serverInfo: {} }, fake);
	await tracker.resolveServer();
	assert.equal(tracker.bmServerId, "LIVE", "falls back to online-first, not nothing");
});

test("poll: one roster read announces joins/leaves; first read after a gap seeds silently", { skip }, async () => {
	let roster = { 1: "Alice" }; // Alice online, Bob gone
	let calls = 0;
	const fake = {
		get: async (path) => {
			calls++;
			assert.equal(path, "/v1/servers/S1/roster", "poll must hit the roster endpoint only");
			return ok({
				data: { id: "S1", type: "server" },
				included: Object.entries(roster).map(([id, name]) => ({ type: "player", id, attributes: { name } })),
			});
		},
		post: async () => ok({ data: [] }),
	};
	const captures = { game: [], discord: [], persisted: 0 };
	const bot = makeBot(captures, fake);
	const tracker = bot.playerTracker;
	tracker.bmServerId = "S1";
	tracker.serverResolved = true;
	tracker.tracked.set("1", { trackedName: "Alice", lastName: "Alice", online: false });
	tracker.tracked.set("2", { trackedName: "Bob", lastName: "Bob", online: true });

	// Unseeded (e.g. loaded during a BM outage): adopt states, announce nothing.
	tracker.stateSeeded = false;
	await tracker.poll();
	assert.equal(captures.game.length, 0, "seed pass must not announce");
	assert.equal(tracker.tracked.get("1").online, true);
	assert.equal(tracker.tracked.get("2").online, false);

	// Seeded: a roster change announces exactly the transitions, in one API call.
	const before = calls;
	roster = { 2: "Bob" }; // Alice left, Bob joined
	await tracker.poll();
	assert.equal(calls - before, 1, "one poll pass = one gateway call");
	assert.deepEqual(captures.game, ["Alice left the server.", "Bob joined the server."]);

	// While blocked, poll makes no calls at all.
	tracker.bmBlockedUntil = Date.now() + 60000;
	const blockedBefore = calls;
	await tracker.poll();
	assert.equal(calls, blockedBefore, "no gateway calls during backoff");
});

test("poll: a tracked player who renamed is still matched by id and shows the new name", { skip }, async () => {
	let roster = {};
	const fake = {
		get: async () =>
			ok({
				data: { id: "S1", type: "server" },
				included: Object.entries(roster).map(([id, name]) => ({ type: "player", id, attributes: { name } })),
			}),
		post: async () => ok({ data: [] }),
	};
	const captures = { game: [], discord: [], persisted: 0 };
	const bot = makeBot(captures, fake);
	const tracker = bot.playerTracker;
	tracker.bmServerId = "S1";
	tracker.serverResolved = true;
	tracker.stateSeeded = true;
	tracker.tracked.set("7", { trackedName: "peter", lastName: "peter", online: false });

	roster = { 7: "Hans" }; // same id, new name, comes online
	await tracker.poll();
	assert.equal(captures.game.at(-1), "Hans (peter, 7) joined the server.");
	assert.equal(captures.discord.at(-1), "Hans (peter, 7) joined the server.");
});

test("gateway 503 blocked answer sets the local quiet window and the reply explains it", { skip }, async () => {
	const bannedUntil = Date.now() + 30 * 60 * 1000;
	const fake = {
		get: async (path) => {
			if (path === "/v1/servers/S1/roster")
				return { ok: false, status: 503, body: { blocked: true, kind: "ip-ban", until: bannedUntil, detail: "Cloudflare IP ban" } };
			throw new Error("unexpected GET " + path);
		},
		post: async () => ok({ data: [] }),
	};
	const captures = { game: [], discord: [], persisted: 0 };
	const bot = makeBot(captures, fake);
	const tracker = bot.playerTracker;
	tracker.bmServerId = "S1";
	tracker.serverResolved = true;
	tracker.tracked.set("1", { trackedName: "Alice", lastName: "Alice", online: false });
	tracker.stateSeeded = true;

	await tracker.poll(); // hits the 503 -> adopts the gateway's until
	assert.equal(tracker.bmBlocked(), true);
	assert.equal(tracker.bmBlockedUntil, bannedUntil);
	assert.equal(tracker.bmBlockKind, "ip-ban");
	assert.equal(captures.game.length, 0, "no transitions fabricated while blocked");

	// !track while blocked: the roster read is skipped and the reply explains.
	await tracker.track("Alice");
	assert.match(captures.game.at(-1), /BattleMetrics is blocking requests from this host/);
});
