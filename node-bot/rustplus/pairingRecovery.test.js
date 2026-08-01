const { test } = require("node:test");
const assert = require("node:assert/strict");
const RustPlusBot = require("./RustPlusBot.js");

// A bot that latched pairing-broken and then recovered used to come back
// half-dead: startUp() only re-subscribes a marker feed it STILL HOLDS, and the
// failure path had released it; both trackers were stopped with a stop() that is
// terminal by design, so start() refused forever after. The bot reported
// wsConnected=true and pairingRejected=false while having no map markers, no
// heli/cargo announcements and no BattleMetrics tracking, until a human
// restarted it.
//
// Object.create skips the constructor, which would dial a real websocket.

function makeBot() {
	const events = [];
	const feed = { subscribe: () => events.push("feed.subscribe") };
	const bot = Object.create(RustPlusBot.prototype);
	bot.botId = "b1";
	bot.server = "1.2.3.4";
	bot.port = "28082";
	bot.log = { info() {}, warn() {}, error() {} };
	bot.stopped = false;
	bot.pairing = { broken: false };
	bot.feed = feed;
	bot.discordChannel = null;
	bot.timers = new Set();
	bot.events = events;
	bot.botManager = {
		logChat: () => {},
		sendMessageToBoundChannels: () => {},
		releaseMarkerFeed: () => events.push("feed.release"),
		getMarkerFeed: () => {
			events.push("feed.acquire");
			return feed;
		},
	};
	bot.playerTracker = {
		stopped: false,
		started: 0,
		stop() {
			this.stopped = true;
		},
		resume() {
			this.stopped = false;
		},
		start() {
			if (this.stopped) return;
			this.started += 1;
		},
	};
	bot.groupTracker = {
		stopped: false,
		started: 0,
		stop() {
			this.stopped = true;
		},
		resume() {
			this.stopped = false;
		},
		start() {
			if (this.stopped) return;
			this.started += 1;
		},
	};
	// startUp() does far more than this test cares about; the parts under test
	// are the feed subscription and the tracker restarts.
	bot.startUp = () => {
		events.push("startUp");
		if (bot.feed) bot.feed.subscribe(bot);
		bot.playerTracker.start();
		bot.groupTracker.start();
	};
	bot.noteAlive = () => {};
	return bot;
}

test("the failure path releases the feed and stops both trackers", () => {
	const bot = makeBot();

	bot.stopPollingForPairingFailure();

	assert.equal(bot.feed, null);
	assert.ok(bot.events.includes("feed.release"));
	assert.equal(bot.playerTracker.stopped, true);
	assert.equal(bot.groupTracker.stopped, true);
});

test("recovery re-acquires the marker feed", () => {
	const bot = makeBot();
	bot.stopPollingForPairingFailure();

	bot.exitPairingFailure();

	assert.ok(bot.feed, "no feed means no heli, cargo, vending or map markers, silently");
	assert.ok(bot.events.includes("feed.acquire"));
	assert.ok(bot.events.includes("feed.subscribe"));
});

test("recovery un-stops both trackers so their polls come back", () => {
	const bot = makeBot();
	bot.stopPollingForPairingFailure();

	bot.exitPairingFailure();

	assert.equal(bot.playerTracker.stopped, false);
	assert.equal(bot.groupTracker.stopped, false);
	assert.equal(bot.playerTracker.started, 1, "BattleMetrics tracking must be polling again");
	assert.equal(bot.groupTracker.started, 1);
});

// stop() is terminal on purpose: it is what a torn-down bot calls. A late
// recovery probe must not resurrect a bot the user stopped.
test("a stopped bot is not resurrected by a late recovery", () => {
	const bot = makeBot();
	bot.stopPollingForPairingFailure();
	bot.stopped = true;

	bot.exitPairingFailure();

	assert.equal(bot.feed, null);
	assert.equal(bot.playerTracker.started, 0);
	assert.ok(!bot.events.includes("startUp"));
});
