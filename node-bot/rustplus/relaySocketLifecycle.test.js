// A relay socket is not a connection until it ANSWERS, and its backoff ladder
// only resets once it has answered AND stayed open 60s (review fixes #3, D).
//
// The relay can accept an upgrade and then close it, or hold it open and say
// nothing. When "open" counted as connected, every such cycle reset the
// backoff ladder and wrote a back-online/offline chat-log row pair, and the
// stall guard redialled at once: a redial storm bounded only by the 12/min
// stack budget. These tests drive the real initConnection / keepConAlive /
// cleanupRustplusInstance against a FAKE RustPlus (injected through the
// require cache, before RustPlusBot loads), so nothing here touches a network.

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");

const created = [];
class FakeRustPlus extends EventEmitter {
	constructor(server, port, playerId, playerToken) {
		super();
		Object.assign(this, { server, port, playerId, playerToken });
		this.open = false;
		this.pending = [];
		this.connects = 0;
		created.push(this);
	}
	connect() {
		this.connects += 1;
		this.websocket = { readyState: 0 };
	}
	disconnect() {
		this.websocket = null;
		this.open = false;
	}
	isConnected() {
		return this.open;
	}
	sendRequest(data, callback) {
		this.pending.push(callback);
	}
	// Test drivers.
	fireOpen() {
		this.open = true;
		this.websocket = { readyState: 1 };
		this.emit("connected");
	}
	fireClose() {
		this.open = false;
		this.websocket = { readyState: 3 };
		this.emit("disconnected");
	}
	answer(msg = { response: { seq: 1 } }) {
		const cb = this.pending.shift();
		if (cb) cb(msg);
	}
}
require.cache[require.resolve("@liamcottle/rustplus.js")] = {
	id: "fake-rustplus",
	filename: require.resolve("@liamcottle/rustplus.js"),
	loaded: true,
	exports: FakeRustPlus,
};

const RustPlusBot = require("./RustPlusBot.js");
const { RelayGate } = require("./relayGate.js");
const { TokenRefusals } = require("./authTokens.js");
const { relayBaseDelay, JITTER } = require("./reconnectPolicy.js");

const STEAM = "76561198000000001";
const noopLog = { info() {}, warn() {}, error() {}, debug() {} };

function makeToken() {
	const iss = Math.floor(Date.now() / 1000);
	const json = JSON.stringify({ steamId: STEAM, iss, exp: iss + 14 * 24 * 3600 });
	return `${Buffer.from(json).toString("base64url")}.sig`;
}

function relayBot({ route = "relay" } = {}) {
	const gate = new RelayGate({ maxDialsPerMin: 1000 });
	gate.load({ tripped: false });
	const rows = [];
	const bot = Object.create(RustPlusBot.prototype);
	Object.assign(bot, {
		botId: "b1",
		log: noopLog,
		stopped: false,
		timers: new Set(),
		serverId: route === "relay" ? "guid-1" : null,
		server: route === "relay" ? null : "1.2.3.4",
		port: route === "relay" ? null : "28082",
		playerId: STEAM,
		playerToken: "-5",
		downSince: null,
		everConnected: false,
		reconnectAttempts: 0,
		lastDownLog: 0,
		nextDialAt: 0,
		lastAliveAt: 0,
		pairing: { broken: false },
		authToken: makeToken(), // this bot's own token (tokens are per bot)
		botManager: {
			relayGate: gate,
			tokenRefusals: new TokenRefusals(),
			logChat: (botId, row) => rows.push(row.message),
			noteRelayFailure: (e) => gate.record(e),
			egressFor: () => ({ id: "direct", agent: null }),
		},
	});
	bot.startUps = 0;
	bot.startUp = () => {
		bot.startUps += 1;
	};
	bot.greetings = [];
	bot.sendTeamMessage = (t) => bot.greetings.push(t);
	return { bot, rows, gate };
}

// One redial "tick": time has passed the backoff, keepConAlive runs.
function tick(bot) {
	bot.nextDialAt = 0;
	bot.keepConAlive();
}

test("relay: open-then-close is a FAILED DIAL — no ladder reset, no back-online row", () => {
	const { bot, rows } = relayBot();
	bot.initConnection();
	let rp = bot.rustplus;
	rp.fireOpen();
	assert.equal(bot.startUps, 1, "startUp runs on open: it sends the requests that prove the socket");
	assert.equal(bot.conn.state, "connecting", "an unanswered relay socket is not connected");
	rp.fireClose();
	assert.equal(bot.lastFailure.kind, "closed_early");
	assert.ok(bot.downSince, "the outage clock runs");

	// The storm the review found: five accept-then-close cycles.
	for (let i = 1; i <= 5; i++) {
		tick(bot);
		assert.equal(bot.reconnectAttempts, i, "the ladder climbs instead of resetting");
		const wait = bot.nextDialAt - Date.now();
		const base = relayBaseDelay(i);
		assert.ok(
			wait >= base * (1 - JITTER) - 50 && wait <= base * (1 + JITTER) + 50,
			`attempt ${i}: waits ${wait}ms on the relay ladder (base ${base})`,
		);
		rp = bot.rustplus;
		rp.fireOpen();
		rp.fireClose();
	}
	assert.equal(rows.filter((r) => /back online/.test(r)).length, 0, "no back-online rows");
	assert.equal(rows.filter((r) => /unreachable|offline/.test(r)).length, 1, "ONE outage row, not one per cycle");
	assert.deepEqual(bot.greetings, [], "never greeted on a socket that never answered");
	assert.equal(bot.everConnected, false);
});

// Age the current socket: it has been open `ms`.
function openFor(bot, ms) {
	bot.socketOpenedAt = Date.now() - ms;
	bot.lastAliveAt = Date.now();
}

test("relay: the first response makes it connected (greeting, row); the ladder waits for 60s open", () => {
	const { bot, rows } = relayBot();
	bot.initConnection();
	bot.rustplus.fireOpen();
	bot.reconnectAttempts = 4;
	const held = Date.now() + 999999;
	bot.nextDialAt = held;
	bot.rustplus.sendRequest({ getInfo: {} }, () => {});
	bot.rustplus.answer();
	assert.equal(bot.socketAnswered, true);
	assert.equal(bot.conn.state, "connected");
	assert.deepEqual(bot.greetings, ["Rustbot started!"], "a cold start greets on the first answer");
	assert.equal(rows.length, 0, "a first connect writes no back-online row");
	assert.equal(bot.socketProven, false, "answered, but not 60s open yet");
	assert.equal(bot.reconnectAttempts, 4, "the ladder is NOT reset by an answer alone");
	assert.equal(bot.nextDialAt, held);

	// 60s open and answering: now it resets (on the checker tick).
	openFor(bot, RustPlusBot.RELAY_PROVEN_AFTER_MS + 1);
	bot.keepConAlive();
	assert.equal(bot.socketProven, true);
	assert.equal(bot.reconnectAttempts, 0);
	assert.equal(bot.nextDialAt, 0);
});

test("relay: a response that lands after 60s open proves it too", () => {
	const { bot } = relayBot();
	bot.initConnection();
	bot.rustplus.fireOpen();
	bot.reconnectAttempts = 3;
	openFor(bot, RustPlusBot.RELAY_PROVEN_AFTER_MS + 1);
	bot.rustplus.sendRequest({ getTeamInfo: {} }, () => {});
	bot.rustplus.answer();
	assert.equal(bot.socketProven, true);
	assert.equal(bot.reconnectAttempts, 0);
});

test("relay: answer-once-then-close inside 60s keeps climbing the ladder", () => {
	const { bot, rows } = relayBot();
	bot.initConnection();
	for (let i = 1; i <= 4; i++) {
		bot.rustplus.fireOpen();
		bot.rustplus.sendRequest({ getInfo: {} }, () => {});
		bot.rustplus.answer(); // answered...
		openFor(bot, 20 * 1000); // ...but only 20s open
		bot.keepConAlive(); // healthy tick: not 60s yet, no proof
		bot.rustplus.fireClose();
		tick(bot);
		assert.equal(bot.reconnectAttempts, i, `cycle ${i}: the ladder climbs`);
		const base = relayBaseDelay(i);
		const wait = bot.nextDialAt - Date.now();
		assert.ok(wait >= base * (1 - JITTER) - 50, `cycle ${i}: waits ${wait}ms (base ${base})`);
	}
	// The user-facing rows may follow each answer and drop, but the cycles are
	// paced by the ladder, never by the 12/min stack budget.
	assert.equal(bot.greetings.length, 1, "greeted once, on the first answer ever");
	assert.ok(rows.length >= 1);
});

test("relay: a socket open 60s that never answered is NOT proven (no time-only proof)", () => {
	const { bot } = relayBot();
	bot.initConnection();
	bot.rustplus.fireOpen();
	bot.reconnectAttempts = 2;
	openFor(bot, RustPlusBot.RELAY_PROVEN_AFTER_MS + 1);
	bot.keepConAlive();
	assert.equal(bot.socketAnswered, false);
	assert.equal(bot.socketProven, false);
	assert.equal(bot.reconnectAttempts, 2);
	assert.equal(bot.conn.state, "connecting", "silent: not connected");
});

test("relay: after a proven socket drops, the next answer writes ONE back-online row", () => {
	const { bot, rows } = relayBot();
	bot.initConnection();
	bot.rustplus.fireOpen();
	bot.rustplus.sendRequest({ getInfo: {} }, () => {});
	bot.rustplus.answer();
	openFor(bot, RustPlusBot.RELAY_PROVEN_AFTER_MS + 1);
	bot.keepConAlive();
	bot.rustplus.fireClose();
	assert.notEqual(bot.lastFailure && bot.lastFailure.kind, "closed_early", "an answered socket's close is a drop");
	tick(bot);
	bot.rustplus.fireOpen();
	assert.equal(rows.filter((r) => /back online/.test(r)).length, 0, "not on open");
	bot.rustplus.sendRequest({ getTeamInfo: {} }, () => {});
	bot.rustplus.answer();
	assert.equal(rows.filter((r) => /back online/.test(r)).length, 1, "on the first response");
	assert.equal(bot.greetings.length, 1, "a reconnect never re-greets");
});

test("relay: a late response from an OLD socket proves nothing about the new one", () => {
	const { bot } = relayBot();
	bot.initConnection();
	const old = bot.rustplus;
	old.fireOpen();
	old.sendRequest({ getInfo: {} }, () => {});
	old.fireClose();
	tick(bot);
	bot.rustplus.fireOpen();
	old.answer(); // arrives after the redial
	assert.equal(bot.socketAnswered, false);
});

test("hibernating relay bot: a silent socket stalls at 150s and redials through the backoff, no loop", () => {
	const { bot } = relayBot();
	bot.hibernation = { hibernating: true, lastTeamOnlineAt: 0 };
	bot.initConnection();
	const first = bot.rustplus;
	first.fireOpen();
	bot.reconnectAttempts = 3;
	bot.nextDialAt = Date.now() + 60000;
	bot.lastAliveAt = Date.now() - RustPlusBot.STALL_MS - 1000; // 31s: inside the 150s verdict
	bot.keepConAlive();
	assert.equal(bot.rustplus, first, "hibernating: 31s of silence is not a stall yet");
	bot.lastAliveAt = Date.now() - RustPlusBot.HIBERNATE_STALL_MS - 1000;
	bot.keepConAlive();
	assert.equal(bot.rustplus, null, "torn down, and not redialled inside the backoff");
	assert.equal(bot.lastFailure.kind, "silent");
	tick(bot);
	assert.ok(bot.rustplus && bot.rustplus !== first);
	assert.equal(bot.reconnectAttempts, 4, "the attempt counts: the ladder keeps climbing");
});

test("stall guard: the redial goes through the backoff, never immediately", () => {
	const { bot } = relayBot();
	bot.initConnection();
	const first = bot.rustplus;
	first.fireOpen();
	bot.reconnectAttempts = 2;
	bot.nextDialAt = Date.now() + 60000; // the ladder says: not yet
	bot.lastAliveAt = Date.now() - RustPlusBot.STALL_MS - 1000;
	bot.keepConAlive();
	assert.equal(first.listenerCount("connected"), 0, "the silent socket was torn down");
	assert.equal(first.cancelled, true);
	assert.equal(bot.rustplus, null, "and NOT redialled inside the backoff");
	assert.equal(bot.lastFailure.kind, "silent", "a relay socket that never answered is a failed dial");
	assert.equal(created.filter((r) => r === first).length, 1);
	// Once the backoff passes, it dials (and the attempt counts).
	tick(bot);
	assert.ok(bot.rustplus && bot.rustplus !== first);
	assert.equal(bot.reconnectAttempts, 3);
});

test("direct route is unchanged: open is proof, ladder resets and back-online is written on open", () => {
	const { bot, rows } = relayBot({ route: "direct" });
	bot.initConnection();
	bot.rustplus.fireOpen();
	assert.equal(bot.socketProven, true);
	assert.equal(bot.conn.state, "connected");
	assert.deepEqual(bot.greetings, ["Rustbot started!"]);
	bot.rustplus.fireClose();
	bot.reconnectAttempts = 3;
	tick(bot);
	bot.rustplus.fireOpen();
	assert.equal(bot.reconnectAttempts, 0);
	assert.equal(rows.filter((r) => /back online/.test(r)).length, 1);
});

test("#7 teardown marks the instance cancelled before disconnecting it", () => {
	const { bot } = relayBot();
	bot.initConnection();
	const rp = bot.rustplus;
	bot.cleanupRustplusInstance();
	assert.equal(rp.cancelled, true);
	assert.equal(bot.rustplus, null);
});

test("hibernating relay bot: answered once then silent is NOT proven at 60s (proof needs a recent answer)", () => {
	const { bot } = relayBot();
	bot.hibernation = { hibernating: true, lastTeamOnlineAt: 0 };
	bot.initConnection();
	bot.rustplus.fireOpen();
	bot.rustplus.sendRequest({ getInfo: {} }, () => {});
	bot.rustplus.answer();
	bot.reconnectAttempts = 3;
	openFor(bot, RustPlusBot.RELAY_PROVEN_AFTER_MS + 1);
	// The one answer was 59s ago: inside the 150s hibernation stall verdict, so
	// the checker still calls the socket healthy, but it is not RECENTLY alive.
	bot.lastResponseAt = Date.now() - 59 * 1000;
	bot.lastAliveAt = bot.lastResponseAt;
	bot.keepConAlive();
	assert.equal(bot.socketProven, false, "an old single answer proves nothing");
	assert.equal(bot.reconnectAttempts, 3, "the ladder is not reset");
	// A fresh answer on the same, 60s-old socket does prove it.
	bot.rustplus.sendRequest({ getTeamInfo: {} }, () => {});
	bot.rustplus.answer();
	assert.equal(bot.socketProven, true);
	assert.equal(bot.reconnectAttempts, 0);
});
