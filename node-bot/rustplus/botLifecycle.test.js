// Teardown invariants for RustPlusBot.stop().
//
// These exist because every one of them was violated in production: the tracker poll
// was never stopped (playerTracker.stop() had no caller at all), ad-hoc retry timers
// were never registered anywhere stop() could reach them, and nothing marked the bot
// terminal — so a callback that had already been queued would happily dial, poll or
// send against a torn-down instance.
//
// stop() is exercised on a hand-built instance rather than a real bot: constructing a
// real one opens a websocket, and the point here is precisely what survives WITHOUT a
// live socket.

const test = require("node:test");
const assert = require("node:assert");
const RustPlusBot = require("./RustPlusBot.js");

const noopLog = { info() {}, warn() {}, error() {}, debug() {} };

// A RustPlusBot with the real prototype (so stop()/later() are the shipping code) but
// stubbed collaborators, and every timer kind a live bot would be holding.
function botWithLiveTimers() {
	const bot = Object.create(RustPlusBot.prototype);
	const cleared = [];

	bot.log = noopLog;
	bot.stopped = false;
	bot.timers = new Set();
	bot.botId = "test-bot";
	bot.server = "1.2.3.4";
	bot.port = 28082;

	// A tracker with a live poll, recording whether it got stopped.
	bot.playerTracker = {
		interval: setInterval(() => {}, 1000),
		reloadTimer: setTimeout(() => {}, 100000),
		stopped: false,
		stop() {
			this.stopped = true;
			clearInterval(this.interval);
			this.interval = null;
			clearTimeout(this.reloadTimer);
			this.reloadTimer = null;
		},
	};

	bot.feed = { unsubscribe() {} };
	bot.botManager = {
		releaseMarkerFeed(b) {
			cleared.push(`feed:${b.botId}`);
		},
	};

	bot.deathInterval = setInterval(() => {}, 1000);
	bot.connectionInterval = setInterval(() => {}, 1000);
	bot.maintenanceInterval = setInterval(() => {}, 1000);
	bot.statusInterval = setInterval(() => {}, 1000);
	bot.connectionTimeout = setTimeout(() => {}, 100000);
	bot.wipeCheckTimeout = setTimeout(() => {}, 100000);

	bot.rustplus = {
		removeAllListeners() {
			cleared.push("listeners");
		},
		on() {},
		disconnect() {
			cleared.push("disconnect");
		},
	};

	return { bot, cleared };
}

test("stop() stops the tracker poll — the leak that ran forever", () => {
	const { bot } = botWithLiveTimers();
	bot.stop();
	assert.strictEqual(bot.playerTracker.stopped, true);
	assert.strictEqual(bot.playerTracker.interval, null, "60s BM poll still armed");
	assert.strictEqual(bot.playerTracker.reloadTimer, null, "reload retry still armed");
});

test("stop() clears every recurring interval and one-shot timeout", () => {
	const { bot } = botWithLiveTimers();
	bot.stop();
	for (const field of [
		"deathInterval",
		"connectionInterval",
		"maintenanceInterval",
		"statusInterval",
		"connectionTimeout",
		"wipeCheckTimeout",
	]) {
		assert.strictEqual(bot[field], null, `${field} survived stop()`);
	}
});

test("stop() tears the socket down and releases the shared feed", () => {
	const { bot, cleared } = botWithLiveTimers();
	bot.stop();
	assert.ok(cleared.includes("listeners"));
	assert.ok(cleared.includes("disconnect"));
	assert.ok(cleared.includes("feed:test-bot"));
	assert.strictEqual(bot.rustplus, null, "torn-down socket must not stay reachable");
});

test("later() timers are tracked, and stop() kills them", () => {
	const { bot } = botWithLiveTimers();
	let fired = false;
	bot.later(() => {
		fired = true;
	}, 5);
	assert.strictEqual(bot.timers.size, 1, "later() must register the timer");
	bot.stop();
	assert.strictEqual(bot.timers.size, 0);
	return new Promise((resolve) =>
		setTimeout(() => {
			assert.strictEqual(fired, false, "a stopped bot's retry timer still fired");
			resolve();
		}, 30),
	);
});

test("later() refuses to arm on an already-stopped bot", () => {
	const { bot } = botWithLiveTimers();
	bot.stop();
	let fired = false;
	const handle = bot.later(() => {
		fired = true;
	}, 1);
	assert.strictEqual(handle, null);
	assert.strictEqual(bot.timers.size, 0);
	return new Promise((resolve) =>
		setTimeout(() => {
			assert.strictEqual(fired, false);
			resolve();
		}, 20),
	);
});

test("a callback already queued when stop() lands does not fire", () => {
	const { bot } = botWithLiveTimers();
	let fired = false;
	bot.later(() => {
		fired = true;
	}, 5);
	// Simulate the race: the timer is due, but stop() runs first. clearTimeout in stop()
	// covers this, and the `stopped` re-check inside later() is the belt to that braces.
	bot.stop();
	return new Promise((resolve) =>
		setTimeout(() => {
			assert.strictEqual(fired, false);
			resolve();
		}, 30),
	);
});

test("stop() is idempotent — a double stop must not throw", () => {
	const { bot } = botWithLiveTimers();
	bot.stop();
	assert.doesNotThrow(() => bot.stop());
});

test("initConnection() is inert on a stopped bot (no resurrection)", () => {
	const { bot } = botWithLiveTimers();
	bot.stop();
	bot.initConnection();
	assert.strictEqual(bot.rustplus, null, "stopped bot rebuilt its socket");
});

test("noteDown() on a stopped bot neither logs nor starts an outage clock", () => {
	const { bot } = botWithLiveTimers();
	bot.stop();
	bot.noteDown("ECONNREFUSED");
	assert.strictEqual(bot.downSince, undefined);
});

test("keepConAlive() on a stopped bot never dials", () => {
	const { bot } = botWithLiveTimers();
	bot.stop();
	assert.doesNotThrow(() => bot.keepConAlive());
	assert.strictEqual(bot.rustplus, null);
});
