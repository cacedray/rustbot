const { test } = require("node:test");
const assert = require("node:assert/strict");
const BotManager = require("./BotManager.js");

// fcmListen semantics matter now that the backend re-pushes every user's
// persisted listener state on each reconnect: "on" must be idempotent (the old
// toggle flipped an already-running listener OFF on exactly that re-push).

function makeManager() {
	const bm = new BotManager();
	bm.starts = 0;
	bm.clients = [];
	bm.fcm = {
		startListener: async () => {
			bm.starts++;
			const client = {
				destroyed: false,
				destroy() {
					this.destroyed = true;
				},
			};
			bm.clients.push(client);
			return client;
		},
	};
	return bm;
}

test('desired "on" is idempotent — a re-push never flips a running listener off', async () => {
	const bm = makeManager();
	assert.equal(await bm.fcmListen("a", "s", "u1", "on"), true);
	assert.equal(await bm.fcmListen("a", "s", "u1", "on"), true);
	assert.equal(await bm.fcmListen("a", "s", "u1", "on"), true);
	assert.equal(bm.starts, 1, "one underlying connection");
	assert.equal(bm.clients[0].destroyed, false);
});

test('desired "off" stops the listener; "off" while stopped is a no-op', async () => {
	const bm = makeManager();
	await bm.fcmListen("a", "s", "u1", "on");
	assert.equal(await bm.fcmListen("a", "s", "u1", "off"), false);
	assert.equal(bm.clients[0].destroyed, true);
	assert.equal(await bm.fcmListen("a", "s", "u1", "off"), false); // no crash
	assert.equal(bm.getFCMState("u1"), false);
});

test('re-link: "off" then "on" replaces the connection (fresh credentials)', async () => {
	const bm = makeManager();
	await bm.fcmListen("old", "old", "u1", "on");
	await bm.fcmListen("new", "new", "u1", "off");
	await bm.fcmListen("new", "new", "u1", "on");
	assert.equal(bm.starts, 2);
	assert.equal(bm.clients[0].destroyed, true, "stale listener torn down");
	assert.equal(bm.clients[1].destroyed, false);
	assert.equal(bm.getFCMState("u1"), true);
});

test("no `desired` keeps the legacy toggle behavior", async () => {
	const bm = makeManager();
	assert.equal(await bm.fcmListen("a", "s", "u1"), true);
	assert.equal(await bm.fcmListen("a", "s", "u1"), false);
	assert.equal(bm.clients[0].destroyed, true);
});
