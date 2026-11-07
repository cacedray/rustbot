const test = require("node:test");
const assert = require("node:assert/strict");
const {
	STATES,
	deriveConnState,
	stepConnState,
	bmServerStatus,
	CONNECT_GRACE_MS,
} = require("./connState.js");

const NOW = 1_789_000_000_000;
const okToken = { state: "ok" };

// A relay bot with nothing wrong except what each test sets.
const relay = (over = {}) => ({
	route: "relay",
	now: NOW,
	connected: false,
	pairingRejected: false,
	gateOpen: true,
	token: okToken,
	accountBusy: false,
	downSince: null,
	lastFailure: null,
	serverStatus: null,
	...over,
});
const direct = (over = {}) => ({
	route: "direct",
	now: NOW,
	connected: false,
	downSince: null,
	directHangups: 0,
	...over,
});
const state = (f) => deriveConnState(f).state;

test("the contract's nine states, no more", () => {
	assert.deepEqual([...STATES].sort(), [
		"account_busy",
		"connected",
		"connecting",
		"down",
		"pairing_rejected",
		"relay_paused",
		"relink_needed",
		"repair_needed",
		"server_offline",
	]);
});

test("connected: socket up", () => {
	assert.equal(state(relay({ connected: true })), "connected");
	assert.equal(state(direct({ connected: true })), "connected");
});

test("connecting: first dial in flight, or down for under 60s", () => {
	assert.equal(state(relay()), "connecting");
	assert.equal(state(relay({ downSince: NOW - CONNECT_GRACE_MS + 1 })), "connecting");
	assert.equal(state(relay({ downSince: NOW - CONNECT_GRACE_MS })), "down");
});

test("server_offline only after 60s and only when BM says not online", () => {
	const longDown = NOW - 2 * CONNECT_GRACE_MS;
	assert.equal(state(relay({ downSince: longDown, serverStatus: "offline" })), "server_offline");
	assert.equal(state(relay({ downSince: longDown, serverStatus: "online" })), "down");
	assert.equal(state(relay({ downSince: longDown, serverStatus: "unknown" })), "down");
	assert.equal(
		state(relay({ downSince: NOW - 1000, serverStatus: "offline" })),
		"connecting",
		"inside the first minute it is still connecting",
	);
	const d = deriveConnState(relay({ downSince: longDown, serverStatus: "unknown" }));
	assert.equal(d.serverStatus, "unknown", "serverStatus rides along");
});

test("relink_needed: token missing, expiring or refused (403)", () => {
	for (const t of [
		{ state: "missing", detail: "no token" },
		{ state: "expiring", detail: "expires in 5 min" },
		{ state: "rejected", status: 403, detail: "403" },
	]) {
		assert.equal(state(relay({ token: t })), "relink_needed", t.state);
	}
});

test("401 is a token refusal the table files under down", () => {
	assert.equal(state(relay({ token: { state: "rejected", status: 401 } })), "down");
});

test("repair_needed: no address at all, or 3 direct hang-ups in a row", () => {
	assert.equal(state({ route: "none", now: NOW }), "repair_needed");
	assert.equal(state(direct({ directHangups: 2, downSince: NOW - 1000 })), "connecting");
	assert.equal(state(direct({ directHangups: 3, downSince: NOW - 1000 })), "repair_needed");
});

test("pairing_rejected: the getInfo latch, even on an open socket", () => {
	assert.equal(state(relay({ connected: true, pairingRejected: true })), "pairing_rejected");
	assert.equal(state(direct({ connected: true, pairingRejected: true })), "pairing_rejected");
});

test("account_busy: the account's relay sockets are taken", () => {
	assert.equal(state(relay({ accountBusy: true })), "account_busy");
});

test("relay_paused: a closed gate beats everything on the relay route", () => {
	assert.equal(
		state(relay({ gateOpen: false, connected: true, pairingRejected: true, accountBusy: true })),
		"relay_paused",
	);
	// ... and never touches a direct bot.
	assert.equal(state(direct({ gateOpen: false, connected: true })), "connected");
});

test("a definitive failure (429, protocol) reads down at once", () => {
	assert.equal(
		state(relay({ downSince: NOW - 1000, lastFailure: { definitive: true, detail: "429" } })),
		"down",
	);
});

test("an open socket outranks a token problem (the relay reads it only at upgrade)", () => {
	assert.equal(state(relay({ connected: true, token: { state: "expiring" } })), "connected");
});

test("stepConnState stamps since only on a state change", () => {
	const a = stepConnState(null, { state: "connecting", detail: "x" }, "relay", 100);
	assert.equal(a.changed, true);
	assert.equal(a.conn.since, 100);
	const b = stepConnState(a.conn, { state: "connecting", detail: "y" }, "relay", 200);
	assert.equal(b.changed, false);
	assert.equal(b.conn.since, 100, "same state keeps since");
	assert.equal(b.conn.detail, "y");
	const c = stepConnState(b.conn, { state: "down", detail: "z", serverStatus: "online" }, "relay", 300);
	assert.equal(c.changed, true);
	assert.deepEqual(c.conn, {
		state: "down",
		route: "relay",
		since: 300,
		detail: "z",
		serverStatus: "online",
	});
});

test("bmServerStatus maps BattleMetrics' attribute", () => {
	const body = (status) => ({ data: { attributes: { status } } });
	assert.deepEqual(bmServerStatus(body("online")), { serverStatus: "online", bmStatus: "online" });
	assert.deepEqual(bmServerStatus(body("offline")), { serverStatus: "offline", bmStatus: "offline" });
	assert.equal(bmServerStatus(body("dead")).serverStatus, "offline");
	assert.equal(bmServerStatus(null).serverStatus, "unknown");
	assert.equal(bmServerStatus({ data: {} }).serverStatus, "unknown");
});
