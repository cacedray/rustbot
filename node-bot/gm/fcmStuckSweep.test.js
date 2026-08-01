const { test } = require("node:test");
const assert = require("node:assert/strict");
const BotManager = require("./BotManager.js");

// getFCMState answers "listening" for any entry in fcmConnections, so a client
// whose socket died and whose retry ladder was dropped looked healthy to the
// settings UI and to the backend forever. The only healer ran on a node-bot to
// backend websocket reconnect, which on a stable stack may not happen for days.

const NOW = 1_800_000_000_000;
const MIN = 60 * 1000;

function manager(clients) {
	const bm = Object.create(BotManager.prototype);
	bm.fcmConnections = clients;
	bm.stopped = [];
	bm.started = [];
	bm.stopFCMConnection = (userId, reason) => {
		bm.stopped.push([userId, reason]);
		delete bm.fcmConnections[userId];
	};
	bm.startFCMConnection = (androidId, securityToken, userId) => {
		bm.started.push([androidId, securityToken, userId]);
	};
	return bm;
}

const client = (over = {}) => ({
	rpmLive: false,
	rpmDeadSince: NOW - 10 * MIN,
	rpmCreds: { androidId: "a", securityToken: "s" },
	...over,
});

test("a listener with no socket for long enough is rebuilt", () => {
	const bm = manager({ u1: client() });

	assert.equal(bm.sweepStuckFcmListeners(NOW), 1);
	assert.deepEqual(bm.stopped[0][0], "u1");
	assert.deepEqual(bm.started[0], ["a", "s", "u1"]);
});

test("a live listener is left alone", () => {
	const bm = manager({ u1: client({ rpmLive: true, rpmDeadSince: null }) });

	assert.equal(bm.sweepStuckFcmListeners(NOW), 0);
	assert.equal(bm.started.length, 0);
});

// push-receiver backs off to at most 15s, so a socket that has been down for
// under a minute is mid-ladder and must not be torn out from under itself.
test("a listener that is merely reconnecting is left alone", () => {
	const bm = manager({ u1: client({ rpmDeadSince: NOW - 30 * 1000 }) });

	assert.equal(bm.sweepStuckFcmListeners(NOW), 0);
});

test("a client with no stored credentials cannot be rebuilt, so it is skipped", () => {
	const bm = manager({ u1: client({ rpmCreds: null }) });

	assert.equal(bm.sweepStuckFcmListeners(NOW), 0);
	assert.equal(bm.stopped.length, 0);
});

test("only the stuck ones are touched", () => {
	const bm = manager({
		healthy: client({ rpmLive: true, rpmDeadSince: null }),
		stuck: client(),
		reconnecting: client({ rpmDeadSince: NOW - 10 * 1000 }),
	});

	assert.deepEqual(bm.stuckFcmUsers(NOW), ["stuck"]);
	bm.sweepStuckFcmListeners(NOW);
	assert.deepEqual(
		bm.started.map((s) => s[2]),
		["stuck"],
	);
});

test("no listeners at all is not an error", () => {
	assert.equal(manager({}).sweepStuckFcmListeners(NOW), 0);
});
