// The relay route as the bot lives it: may-we-dial, what a failed dial does,
// the state it reports, the BattleMetrics status check, gate pause/resume and
// token wake-ups (docs/rustplus-relay.md sections 2-5).
//
// Bots are built with Object.create on the REAL prototype, so every method is
// the shipping code, but nothing dials: initConnection is never called on a
// relay bot here (it would reach companion-rust.facepunch.com).

const test = require("node:test");
const assert = require("node:assert/strict");
const RustPlusBot = require("./RustPlusBot.js");
const { RelayGate } = require("./relayGate.js");
const { TokenRefusals } = require("./authTokens.js");
const { decodeAuthToken: decodeTok } = require("./relayRoute.js");
const { RELAY_429_BACKOFF_MS } = require("./relayRoute.js");
const {
	relayBaseDelay,
	relayReconnectDelay,
	RELAY_STEPS_MS,
	DIRECT_REPAIR_REDIAL_MS,
} = require("./reconnectPolicy.js");

const noopLog = { info() {}, warn() {}, error() {}, debug() {} };
const STEAM = "76561198000000001";
const STEAM2 = "76561198000000002";

// `issOffsetSec` makes a LATER token of the same account (a refusal mark is
// keyed by steamId + iss, so a "new" token must carry a new iss).
function makeToken(steamId, expInMs = 14 * 24 * 3600 * 1000, sig = "sig", issOffsetSec = 0) {
	const iss = Math.floor(Date.now() / 1000) + issOffsetSec;
	const exp = Math.floor((Date.now() + expInMs) / 1000);
	const json = JSON.stringify({ steamId, iss, exp, version: 0 });
	return `${Buffer.from(json).toString("base64url")}.${sig}`;
}

// A stub manager carrying the real gate + registry, recording gate events.
function makeManager({ open = true, gateOpts = {} } = {}) {
	const gate = new RelayGate(gateOpts);
	if (open) gate.load({ tripped: false });
	const events = [];
	const rows = [];
	const reports = [];
	const manager = {
		relayGate: gate,
		tokenRefusals: new TokenRefusals(),
		// Tokens are PER BOT. deliver(token) = "the backend hands this token to
		// the bots made from here on for its Steam account" (what /bots/start
		// does for each of them); makeBot picks it up.
		delivered: {},
		deliver(token) {
			manager.delivered[decodeTok(token).steamId] = token;
		},
		events,
		rows,
		reports,
		egressCalls: 0,
		reportAuthTokenRejected(report) {
			reports.push(report);
			return true;
		},
		noteRelayFailure(e) {
			events.push(e);
			return gate.record(e);
		},
		egressFor() {
			manager.egressCalls += 1;
			return { id: "proxy1", agent: { fake: true } };
		},
		logChat(botId, row) {
			rows.push(row);
		},
		sendMessageToBoundChannels() {},
		releaseMapFeed() {},
		relayRelease(botId) {
			gate.releaseSocket(botId);
		},
	};
	return manager;
}

function makeBot(manager, over = {}) {
	const bot = Object.create(RustPlusBot.prototype);
	bot.botId = over.botId || "b1";
	bot.log = noopLog;
	bot.stopped = false;
	bot.timers = new Set();
	bot.serverId = over.serverId === undefined ? "0a1b2c3d-guid" : over.serverId;
	bot.server = over.server || null;
	bot.port = over.port || null;
	bot.playerId = over.playerId || STEAM;
	bot.playerToken = "-12345";
	bot.downSince = null;
	bot.everConnected = false;
	bot.reconnectAttempts = 0;
	bot.lastDownLog = 0;
	bot.nextDialAt = 0;
	bot.lastAliveAt = 0;
	bot.pairing = { broken: false, rejects: 0, oks: 0, since: 0, error: null };
	bot.discordChannel = null;
	bot.rustplus = null;
	bot.botManager = manager;
	bot.authToken =
		over.token !== undefined ? over.token : manager.delivered[bot.playerId] || null;
	return bot;
}

// --- planDial: the contract's order ---

test("relay: a gate not yet read (boot) blocks the dial -> relay_paused", () => {
	const m = makeManager({ open: false });
	m.deliver(makeToken(STEAM));
	const bot = makeBot(m);
	assert.deepEqual(bot.planDial(), { ok: false, route: "relay", reason: "relay_paused" });
	assert.equal(bot.refreshConnState().state, "relay_paused");
	assert.equal(m.relayGate.holdsSocket("b1"), false, "nothing claimed behind a closed gate");
	assert.equal(m.relayGate.snapshot().dials.lastMinute, 0, "no dial spent");
});

test("relay: no token for the account -> relink_needed, never dials", () => {
	const m = makeManager();
	const bot = makeBot(m);
	assert.equal(bot.planDial().reason, "token");
	assert.equal(bot.refreshConnState().state, "relink_needed");
	assert.equal(m.relayGate.snapshot().dials.lastMinute, 0);
});

test("relay: a token expiring in under 10 minutes is never dialled with", () => {
	const m = makeManager();
	m.deliver(makeToken(STEAM, 5 * 60 * 1000));
	const bot = makeBot(m);
	assert.equal(bot.planDial().reason, "token");
	const conn = bot.refreshConnState();
	assert.equal(conn.state, "relink_needed");
	assert.match(conn.detail, /under the 10 min floor/);
});

test("relay: a token for ANOTHER Steam account does not count", () => {
	const m = makeManager();
	// Handed (wrongly) a token for another account, set directly to bypass
	// setAuthToken's own guard: it still never dials with it.
	const bot = makeBot(m, { token: makeToken(STEAM2) });
	assert.equal(bot.planDial().reason, "token");
	assert.match(bot.refreshConnState().detail, /does not belong to its Steam account/);
});

test("relay: a good token claims an account slot and spends one dial", () => {
	const m = makeManager();
	const token = makeToken(STEAM);
	m.deliver(token);
	const bot = makeBot(m);
	assert.deepEqual(bot.planDial(), { ok: true, route: "relay", token });
	assert.equal(m.relayGate.holdsSocket("b1"), true);
	assert.equal(m.relayGate.snapshot().dials.lastMinute, 1);
	// A peek spends nothing.
	assert.equal(bot.planDial({ consume: false }).ok, true);
	assert.equal(m.relayGate.snapshot().dials.lastMinute, 1);
});

test("relay: a third bot on one Steam account is account_busy and does not dial", () => {
	const m = makeManager();
	m.deliver(makeToken(STEAM));
	const a = makeBot(m, { botId: "a" });
	const b = makeBot(m, { botId: "b" });
	const c = makeBot(m, { botId: "c" });
	assert.equal(a.planDial().ok, true);
	assert.equal(b.planDial().ok, true);
	assert.equal(c.planDial().reason, "account_busy");
	assert.equal(c.refreshConnState().state, "account_busy");
	assert.equal(m.relayGate.snapshot().dials.lastMinute, 2, "the busy bot spent no dial");
	// Stopping one frees its slot for the third.
	a.rustplus = null;
	a.stop();
	assert.equal(c.planDial().ok, true);
});

test("relay: over the stack-wide dial budget the bot waits, keeping its slot", () => {
	const m = makeManager({ gateOpts: { maxDialsPerMin: 1 } });
	m.deliver(makeToken(STEAM));
	m.deliver(makeToken(STEAM2));
	const a = makeBot(m, { botId: "a" });
	const b = makeBot(m, { botId: "b", playerId: STEAM2 });
	assert.equal(a.planDial().ok, true);
	assert.equal(b.planDial().reason, "dial_budget");
	assert.equal(b.refreshConnState().state, "connecting", "budget waits are not a state");
});

test("direct and no-address routes", () => {
	const m = makeManager();
	const legacy = makeBot(m, { serverId: null, server: "1.2.3.4", port: "28082" });
	assert.deepEqual(legacy.planDial(), { ok: true, route: "direct" });
	const nowhere = makeBot(m, { serverId: null });
	assert.equal(nowhere.planDial().reason, "no_address");
	assert.equal(nowhere.refreshConnState().state, "repair_needed");
	assert.equal(nowhere.initConnection(), false, "never dials");
	assert.equal(nowhere.rustplus, null);
});

// --- applyRoute: what the library is handed ---

test("relay route: relay URL + auth subprotocols, never the egress proxy", () => {
	const m = makeManager();
	const bot = makeBot(m);
	bot.rustplus = {};
	bot.applyRoute({ route: "relay", token: makeToken(STEAM) });
	assert.equal(
		bot.rustplus.addressOverride,
		"wss://companion-rust.facepunch.com/socket/0a1b2c3d-guid",
	);
	assert.equal(bot.rustplus.wsProtocols[0], "rustplus.auth.v1");
	assert.equal(bot.rustplus.wsOptions, undefined, "no SOCKS agent on a relay socket");
	assert.equal(m.egressCalls, 0, "the egress pool is not even asked");
});

test("direct route: egress pool as before, no relay fields", () => {
	const m = makeManager();
	const bot = makeBot(m, { serverId: null, server: "1.2.3.4", port: "28082" });
	bot.rustplus = {};
	bot.applyRoute({ route: "direct" });
	assert.equal(bot.rustplus.addressOverride, undefined);
	assert.equal(bot.rustplus.wsProtocols, undefined);
	assert.deepEqual(bot.rustplus.wsOptions, { agent: { fake: true } });
	assert.equal(bot.egressId, "proxy1");
});

// --- failed dials ---

const http = (code) => new Error(`Unexpected server response: ${code}`);

test("relay 403: token marked refused, gate event, relink_needed until the token changes", () => {
	const m = makeManager();
	const token = makeToken(STEAM);
	m.deliver(token);
	const bot = makeBot(m);
	const plan = bot.planDial();
	bot.dialToken = plan.token;
	bot.noteDialFailure(http(403));
	assert.deepEqual(m.events, [{ botId: "b1", steamId: STEAM, kind: "refusal", status: 403 }]);
	assert.equal(m.tokenRefusals.get(token).status, 403);
	assert.equal(bot.conn.state, "relink_needed");
	assert.equal(bot.planDial().reason, "token", "no redial with the refused token");
	// A new token for the account wakes it.
	bot.setAuthToken(makeToken(STEAM, 14 * 24 * 3600 * 1000, "fresh", 1));
	assert.notEqual(bot.conn.state, "relink_needed");
	assert.equal(bot.planDial().ok, true);
});

test("relay 401: down (our bug), still no redial until the token changes", () => {
	const m = makeManager();
	m.deliver(makeToken(STEAM));
	const bot = makeBot(m);
	bot.dialToken = bot.planDial().token;
	bot.noteDialFailure(http(401));
	assert.equal(bot.conn.state, "down");
	assert.equal(m.events[0].kind, "refusal");
	assert.equal(bot.planDial().reason, "token");
});

test("relay 429: a 30 min floor on this bot's next dial, counted as 429", () => {
	const m = makeManager();
	m.deliver(makeToken(STEAM));
	const bot = makeBot(m);
	bot.dialToken = bot.planDial().token;
	const before = Date.now();
	bot.noteDialFailure(http(429));
	assert.equal(m.events[0].kind, "429");
	assert.ok(bot.nextDialAt >= before + RELAY_429_BACKOFF_MS);
	assert.equal(bot.conn.state, "down");
	assert.equal(m.tokenRefusals.get(bot.dialToken), null, "a 429 is not the token's fault");
});

test("relay 404 / 5xx / network: no gate event", () => {
	const m = makeManager();
	m.deliver(makeToken(STEAM));
	const bot = makeBot(m);
	for (const err of [http(404), http(502), Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })]) {
		bot.noteDialFailure(err);
	}
	assert.deepEqual(m.events, []);
	assert.equal(bot.conn.state, "connecting", "inside the first minute");
});

test("an error on an OPEN socket is a drop, not a dial failure", () => {
	const m = makeManager();
	m.deliver(makeToken(STEAM));
	const bot = makeBot(m);
	bot.dialOpened = true;
	bot.noteSocketError(http(403)); // whatever it says, it is not an upgrade answer now
	assert.deepEqual(m.events, []);
	assert.equal(m.tokenRefusals.get(bot.authToken), null);
	assert.ok(bot.downSince, "still an outage");
});

test("three gate refusals across two accounts from bots trip the gate", () => {
	const m = makeManager();
	m.deliver(makeToken(STEAM));
	m.deliver(makeToken(STEAM2));
	const bots = [
		makeBot(m, { botId: "a" }),
		makeBot(m, { botId: "b" }),
		makeBot(m, { botId: "c", playerId: STEAM2 }),
	];
	for (const bot of bots) {
		bot.dialToken = bot.planDial().token;
		bot.noteDialFailure(http(400));
	}
	assert.equal(m.relayGate.isOpen(), false);
	assert.equal(bots[0].refreshConnState().state, "relay_paused");
});

test("direct: 3 hang-ups in a row -> repair_needed and one dial per 30 min", () => {
	const m = makeManager();
	const bot = makeBot(m, { serverId: null, server: "1.2.3.4", port: "28082" });
	const hangup = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
	bot.noteDialFailure(hangup);
	bot.noteDialFailure({ code: "ECONNREFUSED", message: "connect ECONNREFUSED" });
	bot.noteDialFailure(hangup);
	bot.noteDialFailure(hangup);
	assert.equal(bot.directHangups, 2, "a refused dial broke the streak");
	assert.notEqual(bot.conn.state, "repair_needed");
	const before = Date.now();
	bot.noteDialFailure(hangup);
	assert.equal(bot.conn.state, "repair_needed");
	assert.ok(bot.nextDialAt >= before + DIRECT_REPAIR_REDIAL_MS);
	assert.deepEqual(m.events, [], "direct failures never touch the relay gate");
	// It connects after all (owner rolled back): streak and state reset.
	bot.rustplus = { websocket: {}, isConnected: () => true };
	bot.noteConnected();
	assert.equal(bot.directHangups, 0);
	assert.equal(bot.conn.state, "connected");
});

// --- BattleMetrics server status ---

function fakeTracker(answer) {
	const calls = [];
	return {
		calls,
		gatewayUrl: "http://gw",
		bmServerId: "123",
		async resolveServer() {
			calls.push("resolve");
		},
		async bmGet(path) {
			calls.push(path);
			return answer;
		},
	};
}
const settle = () => new Promise((r) => setImmediate(r));

test("down 60s with a non-auth cause: one BM read via the tracker -> server_offline", async () => {
	const m = makeManager();
	m.deliver(makeToken(STEAM));
	const bot = makeBot(m);
	bot.playerTracker = fakeTracker({ data: { attributes: { status: "offline" } } });
	bot.noteDialFailure(http(404));
	assert.equal(bot.maybeCheckServerStatus(), false, "not before 60s");
	bot.downSince = Date.now() - 61 * 1000;
	assert.equal(bot.maybeCheckServerStatus(), true);
	await settle();
	assert.deepEqual(bot.playerTracker.calls, ["/v1/servers/123"]);
	assert.equal(bot.conn.state, "server_offline");
	assert.equal(bot.conn.serverStatus, "offline");
	assert.equal(bot.maybeCheckServerStatus(), false, "at most one read per 5 min");
});

test("BM says online -> stays down with serverStatus online", async () => {
	const m = makeManager();
	m.deliver(makeToken(STEAM));
	const bot = makeBot(m);
	bot.playerTracker = fakeTracker({ data: { attributes: { status: "online" } } });
	bot.noteDialFailure(http(503));
	bot.downSince = Date.now() - 61 * 1000;
	bot.maybeCheckServerStatus();
	await settle();
	assert.equal(bot.conn.state, "down");
	assert.equal(bot.conn.serverStatus, "online");
});

test("an auth failure never asks BattleMetrics", () => {
	const m = makeManager();
	m.deliver(makeToken(STEAM));
	const bot = makeBot(m);
	bot.playerTracker = fakeTracker(null);
	bot.dialToken = bot.planDial().token;
	bot.noteDialFailure(http(403));
	bot.downSince = Date.now() - 10 * 60 * 1000;
	assert.equal(bot.maybeCheckServerStatus(), false);
	assert.deepEqual(bot.playerTracker.calls, []);
});

test("no BM match: unknown, and the search is not repeated for 30 min", async () => {
	const m = makeManager();
	const bot = makeBot(m, { serverId: null, server: "1.2.3.4", port: "28082" });
	const tracker = fakeTracker(null);
	tracker.bmServerId = null;
	bot.playerTracker = tracker;
	assert.deepEqual(await bot.readServerStatus(), { serverStatus: "unknown", bmStatus: null });
	assert.deepEqual(await bot.readServerStatus(), { serverStatus: "unknown", bmStatus: null });
	assert.deepEqual(tracker.calls, ["resolve"], "one search, then cached as no-match");
});

test("gateway not configured: unknown, no call", async () => {
	const bot = makeBot(makeManager());
	bot.playerTracker = { gatewayUrl: "", bmGet: () => assert.fail("must not call") };
	assert.equal((await bot.readServerStatus()).serverStatus, "unknown");
});

// --- gate pause / resume, keepConAlive ---

test("pauseForRelayGate closes the relay socket; resume re-arms the next tick", () => {
	const m = makeManager();
	m.deliver(makeToken(STEAM));
	const bot = makeBot(m);
	let disconnected = false;
	bot.rustplus = {
		websocket: {},
		isConnected: () => true,
		removeAllListeners() {},
		on() {},
		disconnect() {
			disconnected = true;
		},
	};
	m.relayGate.trip("test");
	bot.pauseForRelayGate();
	assert.equal(disconnected, true);
	assert.equal(bot.rustplus, null);
	assert.equal(bot.conn.state, "relay_paused");
	bot.nextDialAt = Date.now() + 60 * 60 * 1000;
	bot.reconnectAttempts = 7;
	m.relayGate.rearm();
	bot.resumeAfterRelayGate();
	assert.equal(bot.nextDialAt, 0);
	assert.equal(bot.reconnectAttempts, 0);
	assert.notEqual(bot.conn.state, "relay_paused");
});

test("pauseForRelayGate leaves direct bots alone", () => {
	const m = makeManager();
	const bot = makeBot(m, { serverId: null, server: "1.2.3.4", port: "28082" });
	const rp = { websocket: {}, isConnected: () => true };
	bot.rustplus = rp;
	bot.pauseForRelayGate();
	assert.equal(bot.rustplus, rp);
});

test("keepConAlive: a blocked relay dial spends no attempt and builds nothing", () => {
	const m = makeManager(); // no token for the account
	const bot = makeBot(m);
	let dialed = 0;
	bot.initConnection = () => {
		dialed += 1;
	};
	bot.keepConAlive();
	bot.keepConAlive();
	assert.equal(dialed, 0);
	assert.equal(bot.reconnectAttempts, 0);
	assert.equal(bot.conn.state, "relink_needed");
	// A HELD first dial is not an outage: no clock, no "Server unreachable" row.
	assert.equal(bot.downSince, null);
	assert.deepEqual(m.rows, []);
	// The token arrives: the next tick dials.
	bot.setAuthToken(makeToken(STEAM));
	bot.keepConAlive();
	assert.equal(dialed, 1);
	assert.equal(bot.reconnectAttempts, 1);
});

test("the pairing latch still works on a relay bot (getInfo not_found -> pairing_rejected)", () => {
	const m = makeManager();
	m.deliver(makeToken(STEAM));
	const bot = makeBot(m);
	bot.rustplus = { websocket: {}, isConnected: () => true };
	bot.notePairingVerdict("rejected", "not_found");
	bot.notePairingVerdict("rejected", "not_found");
	assert.equal(bot.pairingBroken, true);
	assert.equal(bot.conn.state, "pairing_rejected");
	for (const t of bot.timers) clearTimeout(t); // the 30-min reprobe
});

test("connSnapshot is the contract shape", () => {
	const m = makeManager();
	m.deliver(makeToken(STEAM));
	const bot = makeBot(m);
	const snap = bot.connSnapshot();
	assert.deepEqual(Object.keys(snap).sort(), ["detail", "route", "serverStatus", "since", "state"]);
	assert.equal(snap.route, "relay");
});

// --- relay backoff ladder ---

test("relay backoff: 15s, 30s, 60s, 2m, 5m, then a 10m cap", () => {
	assert.deepEqual(RELAY_STEPS_MS, [15000, 30000, 60000, 120000, 300000, 600000]);
	assert.deepEqual(
		[0, 1, 2, 3, 4, 5, 6, 20].map(relayBaseDelay),
		[15000, 15000, 30000, 60000, 120000, 300000, 600000, 600000],
	);
	assert.equal(relayReconnectDelay(3, () => 0.5), 60000, "0.5 = no jitter");
	const lo = relayReconnectDelay(6, () => 0);
	const hi = relayReconnectDelay(6, () => 1);
	assert.ok(lo < 600000 && hi > 600000, "jittered either side");
	const relay = makeBot(makeManager());
	const legacy = makeBot(makeManager(), { serverId: null, server: "1.2.3.4", port: "1" });
	assert.ok(relay.redialDelay(1) >= 10000, "relay starts at ~15s");
	assert.ok(legacy.redialDelay(1) <= 7000, "direct keeps its ~5s first step");
});

// --- relay 403 -> report to the backend (claims only) ---

test("relay 403: the refused token is reported to the backend as {steamId, iss, status}", () => {
	const m = makeManager();
	const token = makeToken(STEAM);
	m.deliver(token);
	const bot = makeBot(m);
	bot.dialToken = bot.planDial().token;
	bot.noteDialFailure(http(403));
	const { iss } = require("./relayRoute.js").decodeAuthToken(token);
	assert.deepEqual(m.reports, [{ steamId: STEAM, iss, status: 403 }]);
	assert.ok(Number.isInteger(iss) && iss < 1e11, "iss is epoch SECONDS");
	assert.ok(!JSON.stringify(m.reports).includes(token), "never the token itself");
});

test("relay 401 / 429 / 404 are not token rejections and are not reported", () => {
	const m = makeManager();
	m.deliver(makeToken(STEAM));
	for (const code of [401, 429, 404]) {
		const bot = makeBot(m, { botId: `b${code}` });
		bot.dialToken = bot.planDial().token;
		bot.noteDialFailure(http(code));
	}
	assert.deepEqual(m.reports, []);
});

test("a held dial (local expiry) never reaches the relay and is never reported", () => {
	const m = makeManager();
	m.deliver(makeToken(STEAM, 5 * 60 * 1000));
	const bot = makeBot(m);
	bot.initConnection = RustPlusBot.prototype.initConnection;
	assert.equal(bot.initConnection(), false);
	bot.keepConAlive();
	assert.equal(bot.conn.state, "relink_needed");
	assert.deepEqual(m.reports, []);
	assert.deepEqual(m.events, []);
});

// --- review fixes ---

test("#6 a re-arm keeps a 429 bot's 30-min floor; other bots dial on the next tick", () => {
	const m = makeManager();
	m.deliver(makeToken(STEAM));
	const limited = makeBot(m, { botId: "limited" });
	limited.dialToken = limited.planDial().token;
	limited.noteDialFailure(http(429));
	const floor = limited.nextDialAt;
	limited.reconnectAttempts = 3;
	const other = makeBot(m, { botId: "other" });
	other.dialToken = other.planDial().token;
	other.noteDialFailure(http(503));
	other.nextDialAt = Date.now() + 600000;
	m.relayGate.trip("test");
	m.relayGate.rearm();
	limited.resumeAfterRelayGate();
	other.resumeAfterRelayGate();
	assert.equal(limited.nextDialAt, floor, "the relay asked THIS bot to wait 30 min");
	assert.equal(limited.reconnectAttempts, 3);
	assert.equal(other.nextDialAt, 0);
	assert.equal(other.reconnectAttempts, 0);
});

test("#14 relay_paused detail is a fixed string, never the trip reason", () => {
	const m = makeManager();
	m.deliver(makeToken(STEAM));
	const bot = makeBot(m);
	m.relayGate.trip("refused bots x,y steam 76561198000000099 by admin Nils");
	const conn = bot.connSnapshot();
	assert.equal(conn.state, "relay_paused");
	assert.equal(conn.detail, "relay gate tripped");
	const unread = makeBot(makeManager({ open: false }));
	assert.equal(unread.connSnapshot().detail, "relay gate state not read from the backend yet");
});

test("#15 a 403 on a token without an iss claim is not reported", () => {
	const m = makeManager();
	const noIss = `${Buffer.from(JSON.stringify({ steamId: STEAM, exp: Math.floor(Date.now() / 1000) + 86400 })).toString("base64url")}.sig`;
	m.deliver(noIss);
	const bot = makeBot(m);
	bot.dialToken = bot.planDial().token;
	assert.equal(bot.dialToken, noIss);
	bot.noteDialFailure(http(403));
	assert.deepEqual(m.reports, []);
	assert.equal(bot.conn.state, "relink_needed", "still refused locally");
});

test("#8 a trip that clears a refusal mark lets the bot dial again after re-arm", () => {
	const m = makeManager();
	const token = makeToken(STEAM);
	m.deliver(token);
	const bot = makeBot(m);
	bot.dialToken = bot.planDial().token;
	bot.noteDialFailure(http(403));
	assert.equal(bot.planDial().reason, "token");
	// What BotManager.dropHeldTokenReports does on a trip:
	const { iss } = require("./relayRoute.js").decodeAuthToken(token);
	m.relayGate.trip("relay-wide 403");
	m.tokenRefusals.clear(STEAM, iss);
	m.relayGate.rearm();
	bot.resumeAfterRelayGate();
	assert.equal(bot.lastFailure, null, "the refusal was ours, not the token's");
	assert.equal(bot.planDial().ok, true);
});

// --- A: setAuthToken (tokens are per bot) ---

test("A setAuthToken: holds only a token for this bot's own Steam account", () => {
	const m = makeManager();
	const bot = makeBot(m);
	const mine = makeToken(STEAM);
	assert.deepEqual(bot.setAuthToken(mine), { applied: true, changed: true });
	assert.equal(bot.authToken, mine);
	assert.deepEqual(bot.setAuthToken(mine), { applied: true, changed: false }, "same token: no wake");
	// Another account's token: "keep" (the /user/authToken meaning) leaves the
	// current one; "clear" (the /bots/start meaning: this IS the token) holds none.
	const theirs = makeToken(STEAM2);
	assert.deepEqual(bot.setAuthToken(theirs), { applied: false, changed: false, reason: "steam_mismatch" });
	assert.equal(bot.authToken, mine);
	bot.setAuthToken(theirs, { onUnusable: "clear" });
	assert.equal(bot.authToken, null);
	assert.equal(bot.refreshConnState().state, "relink_needed");
	assert.equal(bot.setAuthToken("junk").reason, "unreadable");
	bot.setAuthToken(mine);
	assert.equal(bot.planDial().token, mine, "the dial uses exactly this bot's token");
	bot.setAuthToken(null);
	assert.equal(bot.authToken, null);
});

test("A a 403 refuses the token for EVERY bot holding it, not for the account", () => {
	const m = makeManager();
	const shared = makeToken(STEAM);
	const a = makeBot(m, { botId: "a", token: shared });
	const b = makeBot(m, { botId: "b", token: shared });
	const c = makeBot(m, { botId: "c", token: makeToken(STEAM, 14 * 24 * 3600 * 1000, "own", 3) });
	a.dialToken = a.planDial().token;
	a.noteDialFailure(http(403));
	assert.equal(b.planDial().reason, "token", "another bot holding the same token");
	assert.equal(c.planDial().ok, true, "same account, different token (iss): unaffected");
});
