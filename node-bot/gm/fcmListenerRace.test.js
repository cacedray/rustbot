const { test } = require("node:test");
const assert = require("node:assert/strict");
const BotManager = require("./BotManager.js");

// The bug these cover: fcmListen decides "is one already running?" from
// fcmConnections, but startFCMConnection only wrote to it AFTER awaiting the
// connect. Two concurrent "on" pushes — the reconnect restore burst racing an
// off->on flip — each saw "no listener", each built a client, and the loser was
// orphaned: never in the map, so never stoppable, but still subscribed to
// Firebase. Every pairing and raid alarm was then delivered twice, forever.

function makeManager({ connectDelayMs = 5 } = {}) {
	const manager = Object.create(BotManager.prototype);
	manager.fcmConnections = {};
	manager.fcmStarting = {};
	manager.fcmStartTokens = {};

	const built = [];
	manager.fcm = {
		startListener(androidId, securityToken, userId) {
			const client = { userId, destroyed: false, destroy() { this.destroyed = true; } };
			built.push(client);
			return new Promise((resolve) => setTimeout(() => resolve(client), connectDelayMs));
		},
	};
	return { manager, built };
}

test("concurrent starts build exactly one listener", async () => {
	const { manager, built } = makeManager();

	const results = await Promise.all([
		manager.startFCMConnection("android", "secret", "user-1"),
		manager.startFCMConnection("android", "secret", "user-1"),
		manager.startFCMConnection("android", "secret", "user-1"),
	]);

	assert.equal(built.length, 1, "three concurrent 'on' pushes must not build three clients");
	assert.deepEqual(results, [true, true, true], "every caller still gets a success");
	assert.equal(manager.fcmConnections["user-1"], built[0]);
});

test("different users are not coalesced with each other", async () => {
	const { manager, built } = makeManager();

	await Promise.all([
		manager.startFCMConnection("android", "secret", "user-1"),
		manager.startFCMConnection("android", "secret", "user-2"),
	]);

	assert.equal(built.length, 2);
	assert.equal(manager.fcmConnections["user-1"].userId, "user-1");
	assert.equal(manager.fcmConnections["user-2"].userId, "user-2");
});

test("a start that lands after a stop is discarded, not installed", async () => {
	// Otherwise turning the listener off during a connect would quietly resurrect
	// it the moment the connect finished.
	const { manager, built } = makeManager({ connectDelayMs: 10 });

	const starting = manager.startFCMConnection("android", "secret", "user-1");
	manager.stopFCMConnection("user-1");

	assert.equal(await starting, false, "the superseded start reports that it did not install");
	assert.equal(manager.fcmConnections["user-1"], undefined, "no listener should be registered");
	assert.equal(built[0].destroyed, true, "the orphaned client must be torn down, not leaked");
});

test("a later start wins after the connection completes", async () => {
	const { manager, built } = makeManager({ connectDelayMs: 1 });

	await manager.startFCMConnection("android", "secret", "user-1");
	const first = manager.fcmConnections["user-1"];

	// A fresh start once the first has settled is a real restart, not a duplicate:
	// the in-flight guard has already cleared.
	manager.stopFCMConnection("user-1");
	await manager.startFCMConnection("android", "secret", "user-1");

	assert.equal(built.length, 2);
	assert.equal(first.destroyed, true, "the replaced client is destroyed");
	assert.equal(manager.fcmConnections["user-1"], built[1]);
});
