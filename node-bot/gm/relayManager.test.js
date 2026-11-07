// BotManager's side of the relay (docs/rustplus-relay.md sections 4, 6, 7):
// the gate's side effects, the weekly token refresh, relay bots in startServer
// and /stats. No sockets: relay bots here run behind a CLOSED gate (not yet
// read from the backend), which is exactly the state where nothing dials, and
// push/register is an injected fake.

const test = require("node:test");
const assert = require("node:assert/strict");
const BotManager = require("./BotManager.js");
const { DEVICE_ID } = require("../fcm/fcmRegister.js");

const STEAM = "76561198000000001";
const STEAM2 = "76561198000000002";
const GUID = "0a1b2c3d-1111-2222-3333-444455556666";
const settle = () => new Promise((r) => setImmediate(r));

function makeToken(steamId, expInMs = 14 * 24 * 3600 * 1000, sig = "sig") {
	const iss = Math.floor(Date.now() / 1000);
	const exp = Math.floor((Date.now() + expInMs) / 1000);
	return `${Buffer.from(JSON.stringify({ steamId, iss, exp, version: 0 })).toString("base64url")}.${sig}`;
}

function manager({ pushRegister, rest } = {}) {
	const m = new BotManager({ pushRegister });
	m.wss = { sendStatusUpdate() {} };
	m.rest = rest || {
		trips: [],
		relayGateTrip(reason, events) {
			this.trips.push({ reason, events });
			return Promise.resolve(true);
		},
		logChat() {},
	};
	return m;
}

// A fake running bot, recording gate side effects.
function fakeBot(botId, { serverId = GUID, playerId = STEAM } = {}) {
	return {
		botId,
		serverId,
		playerId,
		calls: [],
		pauseForRelayGate() {
			this.calls.push("pause");
		},
		resumeAfterRelayGate() {
			this.calls.push("resume");
		},
		onAuthTokenChanged() {
			this.calls.push("token");
		},
	};
}

// --- the weekly refresh ---

const refreshBody = (over = {}) => ({
	authToken: makeToken(STEAM),
	expoPushToken: "ExponentPushToken[abc]",
	deviceId: DEVICE_ID,
	...over,
});

test("refresh: gate closed -> 503 gate_closed and ZERO Facepunch calls", async () => {
	let called = 0;
	const m = manager({ pushRegister: async () => (called++, { ok: true, status: 200, token: "x" }) });
	// Not loaded = closed.
	assert.deepEqual(await m.refreshAuthToken(refreshBody()), {
		status: 503,
		body: { error: "gate_closed" },
	});
	m.relayGate.load({ tripped: false });
	m.relayGate.trip("test");
	assert.equal((await m.refreshAuthToken(refreshBody())).status, 503);
	assert.equal(called, 0);
	m.shutdown();
});

test("refresh: another stack's device id -> 409 device_mismatch, no call", async () => {
	let called = 0;
	const m = manager({ pushRegister: async () => (called++, { ok: true, status: 200, token: "x" }) });
	m.relayGate.load({ tripped: false });
	const r = await m.refreshAuthToken(refreshBody({ deviceId: `${DEVICE_ID}-other` }));
	assert.deepEqual(r, { status: 409, body: { error: "device_mismatch" } });
	// Absent device_id means "rustplus-mono" (prod's historical id).
	const absent = await m.refreshAuthToken(refreshBody({ deviceId: undefined }));
	assert.equal(absent.status, DEVICE_ID === "rustplus-mono" ? 200 : 409);
	assert.equal(called, DEVICE_ID === "rustplus-mono" ? 1 : 0);
	m.shutdown();
});

test("refresh: an expired token is refused locally (403), never sent, not counted", async () => {
	let called = 0;
	const m = manager({ pushRegister: async () => (called++, { ok: true, status: 200 }) });
	m.relayGate.load({ tripped: false });
	const r = await m.refreshAuthToken(refreshBody({ authToken: makeToken(STEAM, -60000) }));
	assert.equal(r.status, 403);
	assert.equal(called, 0);
	assert.deepEqual(m.relayGate.snapshot().events, []);
	assert.equal((await m.refreshAuthToken(refreshBody({ authToken: "junk" }))).status, 400);
	assert.equal((await m.refreshAuthToken({ authToken: "a.b" })).status, 400);
	m.shutdown();
});

test("refresh: 200 returns Facepunch's new token; the BACKEND files it (not node)", async () => {
	const fresh = makeToken(STEAM, 14 * 24 * 3600 * 1000 + 60000, "fresh");
	const seen = [];
	const m = manager({
		pushRegister: async (authToken, expoPushToken) => {
			seen.push({ authToken, expoPushToken });
			return { ok: true, status: 200, token: fresh };
		},
	});
	m.relayGate.load({ tripped: false });
	const bot = fakeBot("b1");
	m.runningServers.b1 = bot;
	const body = refreshBody();
	const r = await m.refreshAuthToken(body);
	assert.deepEqual(r, { status: 200, body: { token: fresh } });
	assert.deepEqual(seen, [{ authToken: body.authToken, expoPushToken: body.expoPushToken }]);
	// Not applied to any bot: the backend saves it and pushes it back through
	// POST /user/authToken {token, botIds}.
	assert.deepEqual(bot.calls, [], "no bot was handed the token by node itself");
	assert.equal(m.relayGate.snapshot().pushRegister.refresh.lastHour, 1, "one refresh-pool slot spent");
	assert.equal(m.relayGate.snapshot().pushRegister.link.lastHour, 0);
	m.shutdown();
});

test("refresh: 200 without a token is not a success", async () => {
	const m = manager({ pushRegister: async () => ({ ok: true, status: 200, token: null }) });
	m.relayGate.load({ tripped: false });
	assert.deepEqual(await m.refreshAuthToken(refreshBody()), {
		status: 502,
		body: { error: "no_token_in_response" },
	});
	m.shutdown();
});

test("refresh: Facepunch 403 / 429 are answered as such and counted as refresh:<steamId>", async () => {
	const answers = [{ ok: false, status: 403 }, { ok: false, status: 429 }];
	const m = manager({ pushRegister: async () => answers.shift() });
	m.relayGate.load({ tripped: false });
	assert.equal((await m.refreshAuthToken(refreshBody())).status, 403);
	assert.equal((await m.refreshAuthToken(refreshBody())).status, 429);
	const events = m.relayGate.snapshot().events.map((e) => [e.botId, e.kind, e.status]);
	assert.deepEqual(events, [
		[`refresh:${STEAM}`, "refusal", 403],
		[`refresh:${STEAM}`, "429", 429],
	]);
	assert.equal(m.relayGate.isOpen(), true, "one account never trips it alone");
	m.shutdown();
});

test("refresh: 429s for two accounts trip the gate", async () => {
	const m = manager({ pushRegister: async () => ({ ok: false, status: 429 }) });
	m.relayGate.load({ tripped: false });
	await m.refreshAuthToken(refreshBody({ authToken: makeToken(STEAM) }));
	await m.refreshAuthToken(refreshBody({ authToken: makeToken(STEAM2) }));
	assert.equal(m.relayGate.tripped, true);
	await settle();
	assert.equal(m.rest.trips.length, 1, "trip persisted to the backend");
	m.shutdown();
});

test("refresh: Facepunch unreachable / 5xx -> 502, not counted", async () => {
	const answers = [() => Promise.reject(new Error("ETIMEDOUT")), () => ({ ok: false, status: 503 })];
	const m = manager({ pushRegister: async () => answers.shift()() });
	m.relayGate.load({ tripped: false });
	assert.equal((await m.refreshAuthToken(refreshBody())).status, 502);
	assert.equal((await m.refreshAuthToken(refreshBody())).status, 502);
	assert.deepEqual(m.relayGate.snapshot().events, []);
	m.shutdown();
});

// --- gate side effects ---

test("a trip pauses relay bots (deferred), leaves direct bots, and persists", async () => {
	const m = manager();
	m.relayGate.load({ tripped: false });
	const relayA = fakeBot("a");
	const relayB = fakeBot("b", { playerId: STEAM2 });
	const legacy = fakeBot("c", { serverId: null });
	Object.assign(m.runningServers, { a: relayA, b: relayB, c: legacy });
	m.noteRelayFailure({ botId: "a", steamId: STEAM, kind: "429", status: 429 });
	m.noteRelayFailure({ botId: "b", steamId: STEAM2, kind: "429", status: 429 });
	assert.equal(m.relayGate.tripped, true);
	assert.deepEqual(relayA.calls, [], "not from inside the failing bot's error handler");
	await settle();
	assert.deepEqual(relayA.calls, ["pause"]);
	assert.deepEqual(relayB.calls, ["pause"]);
	assert.deepEqual(legacy.calls, [], "direct bots are unaffected");
	assert.equal(m.rest.trips.length, 1);
	assert.match(m.rest.trips[0].reason, /rate limited 2 distinct bots/);
	assert.equal(m.rest.trips[0].events.length, 2);
	m.shutdown();
});

test("an unpersisted trip is retried until the backend has it; re-arm stops that", async () => {
	let attempts = 0;
	const m = manager({
		rest: {
			relayGateTrip() {
				attempts += 1;
				return Promise.resolve(false);
			},
		},
	});
	m.relayGate.load({ tripped: false });
	m.tripRelayGate("test");
	await settle();
	assert.equal(attempts, 1);
	assert.ok(m.relayTripPersistTimer, "retry armed");
	m.rearmRelayGate();
	assert.equal(m.relayTripPersistTimer, null);
	m.shutdown();
});

test("manual trip and re-arm via the manager", async () => {
	const m = manager();
	m.relayGate.load({ tripped: false });
	const bot = fakeBot("a");
	m.runningServers.a = bot;
	const snap = m.tripRelayGate("operator says stop");
	assert.equal(snap.open, false);
	assert.equal(snap.reason, "manual: operator says stop");
	await settle();
	const again = m.tripRelayGate("twice");
	assert.equal(again.reason, "manual: operator says stop", "first reason kept");
	assert.equal(m.rest.trips.length, 1, "persisted once");
	const open = m.rearmRelayGate();
	assert.equal(open.open, true);
	assert.deepEqual(bot.calls, ["pause", "resume"]);
	m.shutdown();
});

test("boot: an unreadable gate stays CLOSED and retries; a read opens it", async () => {
	let fail = true;
	const m = manager({
		rest: {
			getRelayGate: () =>
				fail ? Promise.reject(new Error("HTTP 404")) : Promise.resolve({ tripped: false }),
		},
	});
	const bot = fakeBot("a");
	m.runningServers.a = bot;
	assert.equal(await m.loadRelayGate(), false);
	assert.equal(m.relayGate.isOpen(), false);
	assert.ok(m.relayGateLoadTimer, "retry in 30s armed");
	fail = false;
	assert.equal(await m.loadRelayGate(), true);
	assert.equal(m.relayGate.isOpen(), true);
	assert.deepEqual(bot.calls, ["resume"]);
	m.shutdown();
});

test("boot: a gate read back TRIPPED keeps relay bots paused and is not re-persisted", async () => {
	const m = manager({
		rest: {
			trips: [],
			getRelayGate: () =>
				Promise.resolve({ tripped: true, reason: "earlier trip", since: 5, events: [] }),
			relayGateTrip() {
				this.trips.push(1);
				return Promise.resolve(true);
			},
		},
	});
	const bot = fakeBot("a");
	m.runningServers.a = bot;
	await m.loadRelayGate();
	assert.equal(m.relayGate.isOpen(), false);
	assert.equal(m.relayGate.reason, "earlier trip");
	assert.deepEqual(bot.calls, ["pause"]);
	assert.deepEqual(m.rest.trips, []);
	m.shutdown();
});

// --- relay bots in startServer, /stats, /bots/connections ---

test("startServer: a relay bot (no ip) holds its OWN token and keys on relay:<id>", () => {
	const m = manager();
	const token = makeToken(STEAM);
	m.startServer("bot1", null, null, STEAM, "-5", null, false, null, null, "test", {
		serverId: GUID,
		name: "[EU] Facepunch Premium 1",
		authToken: token,
	});
	const bot = m.runningServers.bot1;
	try {
		assert.ok(bot, "started without ip/port");
		assert.equal(bot.serverId, GUID);
		assert.equal(bot.storedName, "[EU] Facepunch Premium 1");
		assert.equal(bot.routeOf(), "relay");
		assert.equal(bot.authToken, token, "the token is the bot's, set before the first dial");
		// The gate has not been read: nothing was built, nothing dialled.
		assert.equal(bot.rustplus, undefined);
		assert.equal(bot.conn.state, "relay_paused");
		assert.ok(m.mapFeeds[`relay:${GUID}`], "map feed keyed by relay id");

		const stats = m.getRuntimeStats();
		const row = stats.bots[0];
		assert.equal(row.server, `relay:${GUID}`);
		assert.equal(row.route, "relay");
		assert.equal(row.serverId, GUID);
		assert.equal(row.conn.state, "relay_paused");
		assert.equal(row.authTokenExp, bot.authTokenClaims().exp, "claims only");
		assert.equal(row.wsConnected, false, "existing fields kept");
		assert.ok("pairingRejected" in row && "chatMuted" in row && "hibernating" in row);
		assert.equal(stats.relayGate.open, false);
		assert.deepEqual(stats.relayGate.refusedTokens, []);
		assert.ok(!JSON.stringify(stats).includes(token), "the token itself never is");

		assert.deepEqual(Object.keys(m.getConnections()), ["bot1"]);
		assert.equal(m.getConnections().bot1.state, "relay_paused");
	} finally {
		m.stopServer("bot1");
		m.shutdown();
	}
});

test("startServer: learning a relay id rebuilds the instance; same creds keep it", () => {
	const m = manager();
	const common = [STEAM, "-5", null, false, null, null, "test"];
	m.startServer("bot1", null, null, ...common, { serverId: GUID });
	const first = m.runningServers.bot1;
	m.startServer("bot1", null, null, ...common, { serverId: GUID, name: "Renamed" });
	assert.equal(m.runningServers.bot1, first, "idempotent re-push");
	assert.equal(first.storedName, "Renamed");
	m.startServer("bot1", null, null, ...common, { serverId: "other-guid" });
	assert.notEqual(m.runningServers.bot1, first, "a new relay id is a rebuild");
	assert.equal(first.stopped, true);
	m.stopServer("bot1");
	m.shutdown();
});

// --- A: tokens are PER BOT ---

// Two bots on ONE Steam account, owned by different users: the backend only
// ever hands each bot its own owner's token. Gate open, so only a missing
// token holds a bot (and neither may dial: no real network here).
function twoOwnersOneAccount() {
	const m = manager();
	m.relayGate.load({ tripped: false });
	const ownersToken = makeToken(STEAM, 14 * 24 * 3600 * 1000, "owner");
	// Bot A (owner's): delivered with a token. Gate closed for the moment so
	// nothing dials while we set up; reopened below.
	m.relayGate.trip("setup");
	m.startServer("botA", null, null, STEAM, "-5", null, false, null, null, "test", {
		serverId: GUID,
		authToken: ownersToken,
	});
	// Bot B (another user's bot on the same Steam account): no usable token.
	m.startServer("botB", null, null, STEAM, "-6", null, false, null, null, "test", {
		serverId: "other-guid",
		authToken: null,
	});
	return { m, ownersToken, a: m.runningServers.botA, b: m.runningServers.botB };
}

test("A two bots on one Steam account, different owners: each holds only what it was handed", () => {
	const { m, ownersToken, a, b } = twoOwnersOneAccount();
	try {
		assert.equal(a.authToken, ownersToken);
		assert.equal(b.authToken, null, "B never sees A's owner's token");
		assert.equal(b.planDial().ok, false, "B cannot dial with A's token");
		// null on B again (a restore push) touches A not at all.
		m.startServer("botB", null, null, STEAM, "-6", null, false, null, null, "restore", {
			serverId: "other-guid",
			authToken: null,
		});
		assert.equal(a.authToken, ownersToken, "null on one bot does not affect the other");
		assert.equal(m.runningServers.botB.authToken, null);
	} finally {
		m.stopServer("botA");
		m.stopServer("botB");
		m.shutdown();
	}
});

test("A /user/authToken applies ONLY to the listed bots whose steam matches", () => {
	const { m, ownersToken, a, b } = twoOwnersOneAccount();
	try {
		const fresh = makeToken(STEAM, 14 * 24 * 3600 * 1000, "fresh", 5);
		// A token pushed for A only: B (same Steam account) is not touched.
		const r = m.applyAuthToken(fresh, ["botA"]);
		assert.deepEqual(r.applied, ["botA"]);
		assert.equal(a.authToken, fresh);
		assert.equal(b.authToken, null, "not in botIds: not applied");
		// A token for ANOTHER Steam account is never applied, even when listed.
		const foreign = makeToken(STEAM2);
		const f = m.applyAuthToken(foreign, ["botA", "botB"]);
		assert.deepEqual(f.applied, []);
		assert.deepEqual(f.skipped.map((x) => x.reason), ["steam_mismatch", "steam_mismatch"]);
		assert.equal(a.authToken, fresh);
		// Unknown / stopped bots are skipped, not errors.
		assert.deepEqual(m.applyAuthToken(fresh, ["nope"]).skipped, [{ botId: "nope", reason: "not_running" }]);
		// No botIds: accepted, applied to nobody.
		const none = m.applyAuthToken(makeToken(STEAM, 14 * 24 * 3600 * 1000, "x", 9), undefined);
		assert.equal(none.ok, true);
		assert.deepEqual(none.applied, []);
		assert.equal(a.authToken, fresh);
		assert.equal(m.applyAuthToken("junk", ["botA"]).ok, false);
	} finally {
		m.stopServer("botA");
		m.stopServer("botB");
		m.shutdown();
	}
});

test("A an applied token wakes a relink_needed bot", () => {
	const { m, b } = twoOwnersOneAccount();
	try {
		m.relayGate.rearm(); // open again (setup tripped it)
		// B is parked: its slot is free and the gate open, only the token holds it.
		assert.equal(b.refreshConnState().state, "relink_needed");
		// The backend later hands B a token of its own owner's (same account).
		m.relayGate.trip("keep this test offline"); // so the woken bot cannot dial
		const own = makeToken(STEAM, 14 * 24 * 3600 * 1000, "b-owner", 7);
		assert.deepEqual(m.applyAuthToken(own, ["botB"]).applied, ["botB"]);
		assert.equal(b.authToken, own);
		assert.equal(b.relayTokenFact().state, "ok", "no longer relink_needed");
	} finally {
		m.stopServer("botA");
		m.stopServer("botB");
		m.shutdown();
	}
});

test("A /bots/start: absent authToken keeps the instance's token; a rebuild carries it", () => {
	const { m, ownersToken } = twoOwnersOneAccount();
	try {
		m.startServer("botA", null, null, STEAM, "-5", null, false, null, null, "restore", { serverId: GUID });
		assert.equal(m.runningServers.botA.authToken, ownersToken, "absent: kept");
		const before = m.runningServers.botA;
		m.startServer("botA", null, null, STEAM, "-9", null, false, null, null, "fcm", { serverId: GUID });
		assert.notEqual(m.runningServers.botA, before, "new playerToken: rebuilt");
		assert.equal(m.runningServers.botA.authToken, ownersToken, "and the token came along");
		// A FRESH instance with the key absent has none.
		m.startServer("botC", null, null, STEAM, "-7", null, false, null, null, "test", { serverId: "c-guid" });
		assert.equal(m.runningServers.botC.authToken, null);
		// A string for another Steam account: this bot holds none.
		m.startServer("botA", null, null, STEAM, "-9", null, false, null, null, "test", {
			serverId: GUID,
			authToken: makeToken(STEAM2),
		});
		assert.equal(m.runningServers.botA.authToken, null);
	} finally {
		for (const id of ["botA", "botB", "botC"]) m.stopServer(id);
		m.shutdown();
	}
});

test("A a refused token (steamId, iss) is never dialled by ANY bot holding it", () => {
	const m = manager();
	const shared = makeToken(STEAM);
	m.tokenRefusals.mark(shared, 403);
	m.relayGate.trip("offline");
	m.startServer("botA", null, null, STEAM, "-5", null, false, null, null, "test", { serverId: GUID, authToken: shared });
	try {
		const fact = m.runningServers.botA.relayTokenFact();
		assert.equal(fact.state, "rejected");
		assert.equal(fact.status, 403);
	} finally {
		m.stopServer("botA");
		m.shutdown();
	}
});

// --- relay 403 -> POST /system/authTokenRejected (held, once per token, retried) ---

function reportingRest(answers) {
	const calls = [];
	return {
		calls,
		reportAuthTokenRejected(steamId, iss, status) {
			calls.push({ steamId, iss, status });
			const next = answers.length ? answers.shift() : true;
			return typeof next === "function" ? next() : Promise.resolve(next);
		},
	};
}
const afterWindow = (m) => Date.now() + m.relayGate.windowMs + 1;

test("a refusal report is HELD for one gate window, then delivered once", async () => {
	const rest = reportingRest([true]);
	const m = manager({ rest });
	m.relayGate.load({ tripped: false });
	assert.equal(m.reportAuthTokenRejected({ steamId: STEAM, iss: 1788000000, status: 403 }), true);
	await settle();
	assert.deepEqual(rest.calls, [], "nothing sent inside the window");
	assert.ok(m.tokenRejectionTimer, "a release timer is armed");
	m.tokenRejectionTick(Date.now() + 60000);
	await settle();
	assert.deepEqual(rest.calls, [], "still inside the window");
	m.tokenRejectionTick(afterWindow(m));
	await settle();
	assert.deepEqual(rest.calls, [{ steamId: STEAM, iss: 1788000000, status: 403 }]);
	m.tokenRejectionTick(afterWindow(m));
	await settle();
	assert.equal(rest.calls.length, 1, "a delivered report is never re-sent");
	assert.equal(m.tokenRejectionTimer, null, "nothing left to do");
	m.shutdown();
});

test("once per (steamId, iss): a second bot on the same token adds nothing", async () => {
	const rest = reportingRest([true, true]);
	const m = manager({ rest });
	m.relayGate.load({ tripped: false });
	assert.equal(m.reportAuthTokenRejected({ steamId: STEAM, iss: 1788000000, status: 403 }), true);
	assert.equal(m.reportAuthTokenRejected({ steamId: STEAM, iss: 1788000000, status: 403 }), false);
	assert.equal(m.reportAuthTokenRejected({ steamId: STEAM, iss: 1789000000, status: 403 }), true, "the next token is a new report");
	m.tokenRejectionTick(afterWindow(m));
	await settle();
	assert.equal(rest.calls.length, 2);
	m.shutdown();
});

test("a report with no iss is never queued", () => {
	const m = manager({ rest: reportingRest([]) });
	m.relayGate.load({ tripped: false });
	assert.equal(m.reportAuthTokenRejected({ steamId: STEAM, iss: null, status: 403 }), false);
	assert.equal(m.reportAuthTokenRejected({ steamId: STEAM, iss: undefined, status: 403 }), false);
	assert.equal(m.reportAuthTokenRejected({ steamId: STEAM, iss: "x", status: 403 }), false);
	assert.equal(m.tokenRejectionReports.size, 0);
	m.shutdown();
});

test("a released report is retried every 30s until the backend answers 2xx", async () => {
	const rest = reportingRest([false, () => Promise.reject(new Error("HTTP 502")), true]);
	const m = manager({ rest });
	m.relayGate.load({ tripped: false });
	m.reportAuthTokenRejected({ steamId: STEAM, iss: 1788000000, status: 403 });
	m.tokenRejectionTick(afterWindow(m));
	await settle();
	assert.ok(m.tokenRejectionTimer, "retry armed after a false");
	m.tokenRejectionTick(afterWindow(m));
	await settle();
	assert.ok(m.tokenRejectionTimer, "and after a rejection");
	m.tokenRejectionTick(afterWindow(m));
	await settle();
	assert.equal(rest.calls.length, 3);
	assert.equal(m.tokenRejectionTimer, null, "delivered: no more retries");
	m.shutdown();
});

test("a trip DROPS held reports and undoes their refusal marks (relay-wide 403 = our problem)", async () => {
	const rest = reportingRest([]);
	const m = manager({ rest });
	m.relayGate.load({ tripped: false });
	const token = makeToken(STEAM);
	const { iss } = require("../rustplus/relayRoute.js").decodeAuthToken(token);
	m.tokenRefusals.mark(token, 403);
	m.reportAuthTokenRejected({ steamId: STEAM, iss, status: 403 });
	m.tripRelayGate("relay-wide 403");
	assert.equal(m.tokenRejectionReports.size, 0, "held report dropped");
	assert.equal(m.tokenRefusals.get(token), null, "the token is not treated as refused any more");
	m.tokenRejectionTick(afterWindow(m));
	await settle();
	assert.deepEqual(rest.calls, [], "the backend is never told");
	// An answer that lands while tripped is part of the incident: not queued,
	// and (E) its refusal mark is cleared in the same branch.
	const late = makeToken(STEAM2);
	m.tokenRefusals.mark(late, 403); // what the bot's 403 handler just did
	const lateIss = require("../rustplus/relayRoute.js").decodeAuthToken(late).iss;
	assert.equal(m.reportAuthTokenRejected({ steamId: STEAM2, iss: lateIss, status: 403 }), false);
	assert.equal(m.tokenRefusals.get(late), null, "E: not stuck relink_needed after the re-arm");
	m.shutdown();
});

test("a RELEASED report survives a later trip and is delivered gate-independently", async () => {
	const rest = reportingRest([false, true]);
	const m = manager({ rest });
	m.relayGate.load({ tripped: false });
	m.reportAuthTokenRejected({ steamId: STEAM, iss: 1, status: 403 });
	m.tokenRejectionTick(afterWindow(m)); // released; first send fails
	await settle();
	m.tripRelayGate("later, unrelated");
	m.tokenRejectionTick(afterWindow(m));
	await settle();
	assert.equal(rest.calls.length, 2, "sent while the gate is tripped: it goes to OUR backend");
	m.shutdown();
});

test("RestHandler posts {steamId, iss, status} to /system/authTokenRejected", async () => {
	const RestHandler = require("../rest/RestHandler.js");
	const sent = [];
	const fake = {
		tryBool: (method, path, body) => {
			sent.push({ method, path, body });
			return Promise.resolve(true);
		},
	};
	assert.equal(
		await RestHandler.prototype.reportAuthTokenRejected.call(fake, STEAM, 1788000000, 403),
		true,
	);
	assert.deepEqual(sent, [
		{
			method: "POST",
			path: "/system/authTokenRejected",
			body: { steamId: STEAM, iss: 1788000000, status: 403 },
		},
	]);
});

test("/bots/start with authToken: null and a serverId -> relink_needed, no dial, no gate event", () => {
	const m = manager();
	m.relayGate.load({ tripped: false }); // gate OPEN: only the missing token can hold it
	// (Tokens are per bot: nothing about other bots matters here.)
	const { parseStartBody } = require("../rest/routes/bots.js");
	const parsed = parseStartBody({
		id: "bot1",
		ip: null,
		port: null,
		steam: STEAM,
		token: "-5",
		serverId: GUID,
		name: "S",
		authToken: null,
	});
	assert.equal(parsed.ok, true);
	assert.equal(parsed.start.authToken, null);
	const s = parsed.start;
	m.startServer(s.id, s.ip, s.port, s.steam, s.token, null, false, null, null, "restore", {
		serverId: s.serverId,
		name: s.name,
		authToken: s.authToken,
	});
	const bot = m.runningServers.bot1;
	try {
		assert.equal(bot.authToken, null);
		assert.equal(bot.conn.state, "relink_needed");
		assert.equal(bot.rustplus, undefined, "no socket was built");
		bot.keepConAlive(); // a checker tick does not dial either
		assert.equal(bot.rustplus, undefined);
		assert.equal(bot.reconnectAttempts, 0);
		const gate = m.relayGate.snapshot();
		assert.equal(gate.dials.lastMinute, 0, "no relay dial spent");
		assert.deepEqual(gate.events, [], "no gate event");
		assert.equal(m.tokenRejectionReports.size, 0, "nothing reported");
	} finally {
		m.stopServer("bot1");
		m.shutdown();
	}
});

// --- review fixes (#5 #6 #9 #10 #14 #15) ---

function linkManager({ registerCredentials, pushRegister } = {}) {
	const m = manager({ pushRegister });
	m.registerCredentials = registerCredentials;
	return m;
}

test("B link: ONLY a Facepunch 429 counts (as link:<userId>); 401/403/4xx count nothing", async () => {
	const statuses = [403, 401, 400, 429, 503];
	const m = linkManager({
		registerCredentials: async (authToken, push) => {
			await push(authToken, "expo");
			const status = statuses.shift();
			// What fcmRegister.registerWithRustPlus throws for a Facepunch answer.
			throw Object.assign(new Error(`companion push/register failed: ${status}`), {
				status,
				facepunch: true,
			});
		},
		pushRegister: async () => ({ ok: false, status: 0 }),
	});
	m.relayGate.load({ tripped: false });
	for (let i = 0; i < 5; i++) {
		const r = await m.linkRustPlus(makeToken(STEAM), "u1");
		assert.equal(r.status, 500);
		assert.deepEqual(r.body, { error: "fcm register failed" });
	}
	const events = m.relayGate.snapshot().events.map((e) => [e.botId, e.kind, e.status, e.steamId]);
	assert.deepEqual(events, [["link:u1", "429", 429, null]], "no self-claimed Steam id either");
	m.shutdown();
});

test("B junk link attempts across claimed Steam ids can no longer trip the gate", async () => {
	const m = linkManager({
		registerCredentials: async () => {
			throw Object.assign(new Error("x"), { status: 403, facepunch: true });
		},
	});
	m.relayGate.load({ tripped: false });
	for (const [steam, user] of [[STEAM, "u1"], [STEAM2, "u2"], [STEAM, "u3"], [STEAM2, "u4"]]) {
		await m.linkRustPlus(makeToken(steam), user);
	}
	assert.equal(m.relayGate.isOpen(), true);
	assert.deepEqual(m.relayGate.snapshot().events, []);
	m.shutdown();
});

test("C errors from Firebase/GCM/FCM/Expo (status, but no facepunch tag) never count", async () => {
	const m = linkManager({
		registerCredentials: async () => {
			// e.g. an axios error from the Expo token exchange, or a GCM check-in.
			throw Object.assign(new Error("Request failed with status code 429"), { status: 429 });
		},
	});
	m.relayGate.load({ tripped: false });
	await m.linkRustPlus(makeToken(STEAM), "u1");
	await m.linkRustPlus(makeToken(STEAM), "u2");
	assert.deepEqual(m.relayGate.snapshot().events, []);
	assert.equal(m.relayGate.isOpen(), true);
	m.shutdown();
});

test("C fcmRegister tags ONLY the push/register call's errors as Facepunch's", async () => {
	const { registerRustPlusCredentials } = require("../fcm/fcmRegister.js");
	// registerRustPlusCredentials would first call Google and Expo; the tagging
	// lives in registerWithRustPlus, exercised here through the injected call.
	const fr = require("../fcm/fcmRegister.js");
	assert.equal(typeof registerRustPlusCredentials, "function");
	const tagged = await fr.registerWithRustPlus("t", "e", async () => ({ ok: false, status: 429 })).catch((e) => e);
	assert.equal(tagged.facepunch, true);
	assert.equal(tagged.status, 429);
	const net = await fr.registerWithRustPlus("t", "e", async () => {
		throw new Error("ECONNRESET");
	}).catch((e) => e);
	assert.equal(net.facepunch, true, "a network failure of the Facepunch call is Facepunch's");
	const ours = await fr.registerWithRustPlus("t", "e", async () => {
		throw Object.assign(new Error("budget"), { budget: true });
	}).catch((e) => e);
	assert.equal(ours.facepunch, undefined, "our own budget/gate refusals are not");
});

test("B link: link:unknown when the body carries no userId", async () => {
	const m = linkManager({
		registerCredentials: async () => {
			throw Object.assign(new Error("x"), { status: 429, facepunch: true });
		},
	});
	m.relayGate.load({ tripped: false });
	await m.linkRustPlus(makeToken(STEAM), undefined);
	assert.equal(m.relayGate.snapshot().events[0].botId, "link:unknown");
	m.shutdown();
});

test("#5 link: success returns the blob and files NOTHING in the registry", async () => {
	const m = linkManager({
		registerCredentials: async (authToken, push) => {
			const res = await push(authToken, "expo");
			return { rustplus_auth_token: res.token, device_id: DEVICE_ID };
		},
		pushRegister: async () => ({ ok: true, status: 200, token: makeToken(STEAM, 14 * 24 * 3600 * 1000, "f") }),
	});
	m.relayGate.load({ tripped: false });
	const r = await m.linkRustPlus(makeToken(STEAM), "u1");
	assert.equal(r.status, 200);
	assert.equal(r.body.device_id, DEVICE_ID);
	assert.deepEqual(m.relayGate.snapshot().pushRegister.link, { lastHour: 1, maxPerHour: 20 });
	m.shutdown();
});

test("#5 link: gate closed -> 503 before any step; closing mid-flight -> 503, no Facepunch call", async () => {
	let pushed = 0;
	let started = 0;
	const m = linkManager({
		registerCredentials: async (authToken, push) => {
			started += 1;
			m.relayGate.trip("tripped while Google/Expo were running");
			return push(authToken, "expo");
		},
		pushRegister: async () => (pushed++, { ok: true, status: 200, token: "x" }),
	});
	assert.deepEqual((await m.linkRustPlus(makeToken(STEAM), "u1")).body, { error: "gate_closed" });
	assert.equal(started, 0, "gate unread: not even the FCM step");
	m.relayGate.load({ tripped: false });
	assert.deepEqual((await m.linkRustPlus(makeToken(STEAM), "u1")).body, { error: "gate_closed" });
	assert.equal(pushed, 0);
	m.shutdown();
});

test("F budget: link and refresh pools of 20 each, independent; over it 429 budget, no call, no gate count", async () => {
	let pushed = 0;
	const m = linkManager({
		registerCredentials: async (authToken, push) => push(authToken, "expo").then(() => ({ ok: 1 })),
		pushRegister: async () => (pushed++, { ok: true, status: 200, token: makeToken(STEAM) }),
	});
	m.relayGate.load({ tripped: false });
	for (let i = 0; i < 20; i++) assert.equal((await m.linkRustPlus(makeToken(STEAM), "u1")).status, 200);
	assert.deepEqual(await m.linkRustPlus(makeToken(STEAM), "u1"), { status: 429, body: { error: "budget" } });
	assert.equal(pushed, 20, "over budget: nothing reached Facepunch");
	// Junk links spent the link pool; the weekly refresh still has all of its own.
	for (let i = 0; i < 20; i++) assert.equal((await m.refreshAuthToken(refreshBody())).status, 200);
	assert.deepEqual(await m.refreshAuthToken(refreshBody()), { status: 429, body: { error: "budget" } });
	assert.equal(pushed, 40);
	assert.deepEqual(m.relayGate.snapshot().events, [], "nothing was counted toward the gate");
	assert.deepEqual(m.relayGate.snapshot().pushRegister, {
		link: { lastHour: 20, maxPerHour: 20 },
		refresh: { lastHour: 20, maxPerHour: 20 },
	});
	m.shutdown();
});

test("#10 refresh: a Facepunch 401/403 marks the token refused (by steamId+iss) for every bot", async () => {
	const answers = [{ ok: false, status: 403 }, { ok: false, status: 401 }];
	const m = manager({ pushRegister: async () => answers.shift() });
	m.relayGate.load({ tripped: false });
	const token = makeToken(STEAM);
	await m.refreshAuthToken(refreshBody({ authToken: token }));
	assert.equal(m.tokenRefusals.get(token).status, 403);
	const other = makeToken(STEAM2);
	await m.refreshAuthToken(refreshBody({ authToken: other }));
	assert.equal(m.tokenRefusals.get(other).status, 401);
	m.shutdown();
});

test("A /bots/start authToken: null leaves THIS bot without a token, absent keeps it", () => {
	const m = manager();
	const token = makeToken(STEAM);
	m.startServer("bot1", null, null, STEAM, "-5", null, false, null, null, "test", {
		serverId: GUID,
		authToken: token,
	});
	m.startServer("bot1", null, null, STEAM, "-5", null, false, null, null, "test", { serverId: GUID });
	assert.equal(m.runningServers.bot1.authToken, token, "absent: kept");
	m.startServer("bot1", null, null, STEAM, "-5", null, false, null, null, "test", {
		serverId: GUID,
		authToken: null,
	});
	assert.equal(m.runningServers.bot1.authToken, null, "null: this bot has no usable token");
	assert.equal(m.runningServers.bot1.conn.state, "relay_paused", "gate unread here");
	m.stopServer("bot1");
	m.shutdown();
});

test("#9 boot: a 200 without a boolean `tripped` is unreadable: gate stays CLOSED and retries", async () => {
	for (const answer of [null, "", {}, { tripped: "false" }, { tripped: 0 }, []]) {
		const m = manager({ rest: { getRelayGate: () => Promise.resolve(answer) } });
		assert.equal(await m.loadRelayGate(), false, JSON.stringify(answer));
		assert.equal(m.relayGate.isOpen(), false, JSON.stringify(answer));
		assert.ok(m.relayGateLoadTimer, "retry armed");
		m.shutdown();
	}
	const ok = manager({ rest: { getRelayGate: () => Promise.resolve({ tripped: false }) } });
	assert.equal(await ok.loadRelayGate(), true);
	assert.equal(ok.relayGate.isOpen(), true);
	ok.shutdown();
});

test("#6 re-arm on an already-open gate is a no-op for bots; a re-read open gate does not resume", async () => {
	const m = manager({ rest: { getRelayGate: () => Promise.resolve({ tripped: false }) } });
	await m.loadRelayGate(); // closed -> open: resumes
	const bot = fakeBot("a");
	m.runningServers.a = bot;
	m.rearmRelayGate();
	assert.deepEqual(bot.calls, [], "re-arm of an open gate touched nobody");
	await m.loadRelayGate(); // open -> open
	assert.deepEqual(bot.calls, [], "nor did a second read");
	m.shutdown();
});

test("#14 the trip reason never reaches a bot's connection detail", () => {
	const m = manager();
	m.relayGate.load({ tripped: false });
	m.startServer("bot1", null, null, STEAM, "-5", null, false, null, null, "test", { serverId: GUID });
	try {
		m.tripRelayGate("bots a,b steam 76561198000000099 admin Nils");
		const conn = m.getConnections().bot1;
		assert.equal(conn.state, "relay_paused");
		assert.equal(conn.detail, "relay gate tripped");
		assert.match(m.relayGateSnapshot().reason, /admin Nils/, "the admin view keeps it");
		assert.match(m.getRuntimeStats().relayGate.reason, /admin Nils/);
	} finally {
		m.stopServer("bot1");
		m.shutdown();
	}
});

test("#15 commands against a bot with no socket answer not_connected, the channel hears it once", () => {
	const m = manager();
	const sent = [];
	m.sendMessageToBoundChannels = (channelId, message) => sent.push(message);
	m.logChat = () => {};
	const bot = {
		botId: "b1",
		discordChannel: "c1",
		rustplus: null,
		RustCommandHandler: {
			dispatch: () => {
				throw new TypeError("Cannot read properties of null (reading 'send')");
			},
		},
		relayChatToGame: () => assert.fail("nothing may be relayed"),
	};
	m.runningServers.b1 = bot;
	assert.equal(m.webChat("b1", "web", "!pop"), "not_connected");
	assert.equal(m.webChat("b1", "web", "hello"), "not_connected");
	assert.equal(m.handleDiscordCommand("c1", "!pop", "x"), "not_connected");
	assert.equal(m.relayDiscordChat("c1", "x", "hi"), "not_connected");
	assert.equal(sent.length, 1, "one notice per 30s, not one per message");
	assert.doesNotMatch(sent[0], /\u2014/, "no em dash in user copy");
	assert.equal(m.isBotConnected("b1"), false);
	assert.equal(m.isBotConnected("nope"), null);
	m.shutdown();
});

test("#15 a dispatch that throws anyway (socket died mid-command) is contained", () => {
	const m = manager();
	m.logChat = () => {};
	const RustPlusBot = require("../rustplus/RustPlusBot.js");
	const bot = Object.create(RustPlusBot.prototype);
	bot.botId = "b1";
	bot.log = { info() {}, warn() {}, error() {}, debug() {} };
	bot.rustplus = { websocket: {}, isConnected: () => true };
	bot.RustCommandHandler = {
		dispatch: () => {
			throw new TypeError("boom");
		},
	};
	m.runningServers.b1 = bot;
	assert.doesNotThrow(() => m.webChat("b1", "web", "!pop"));
	m.shutdown();
});
