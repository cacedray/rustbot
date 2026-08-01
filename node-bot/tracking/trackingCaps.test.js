const { test } = require("node:test");
const assert = require("node:assert/strict");
const GroupTracker = require("./GroupTracker.js");
const PlayerTracker = require("./PlayerTracker.js");

// Track groups, group members and the flat tracked list are all persisted by
// re-serialising the WHOLE structure and POSTing it, and they all ride the 2s
// dashboard push. Unbounded, the n-th !tgnew ships n groups: quadratic write
// amplification into one Mongo document with a hard 16 MB ceiling, past which
// EVERY write to that bot fails and it loses device and tracking persistence.
// In-game chat, where anyone in the team can type, is one of the ways in.

function groupTracker() {
	const bot = {
		botId: "b1",
		serverInfo: { mapSize: 4000 },
	};
	const gt = new GroupTracker(bot);
	gt.persists = 0;
	gt.persist = () => {
		gt.persists += 1;
	};
	return gt;
}

test("track groups stop at the cap", () => {
	const gt = groupTracker();

	for (let i = 0; i < GroupTracker.MAX_GROUPS; i++) {
		assert.ok(gt.addGroup(1000, 1000).name, `group ${i} should be placed`);
	}
	const refused = gt.addGroup(1000, 1000);

	assert.equal(refused.error, "too-many");
	assert.equal(refused.limit, GroupTracker.MAX_GROUPS);
	assert.equal(gt.groups.size, GroupTracker.MAX_GROUPS);
});

test("a refused group costs no write", () => {
	const gt = groupTracker();
	for (let i = 0; i < GroupTracker.MAX_GROUPS; i++) gt.addGroup(1000, 1000);
	const writes = gt.persists;

	for (let i = 0; i < 50; i++) gt.addGroup(1000, 1000);

	assert.equal(gt.persists, writes);
});

test("deleting a group frees a slot", () => {
	const gt = groupTracker();
	const names = [];
	for (let i = 0; i < GroupTracker.MAX_GROUPS; i++) names.push(gt.addGroup(1000, 1000).name);
	assert.equal(gt.addGroup(1000, 1000).error, "too-many");

	gt.deleteGroup(names[0]);

	assert.ok(gt.addGroup(1000, 1000).name);
});

test("group members stop at the cap", () => {
	const gt = groupTracker();
	const name = gt.addGroup(1000, 1000).name;
	const group = gt.groups.get(name);

	for (let i = 0; i < GroupTracker.MAX_MEMBERS; i++) {
		assert.equal(gt._add(name, group, `id-${i}`, `p${i}`, false).status, "added");
	}
	const refused = gt._add(name, group, "one-too-many", "p", false);

	assert.equal(refused.status, "group-full");
	assert.equal(refused.limit, GroupTracker.MAX_MEMBERS);
	assert.equal(group.members.size, GroupTracker.MAX_MEMBERS);
});

test("the flat tracked list stops at the cap", () => {
	const pt = Object.create(PlayerTracker.prototype);
	pt.tracked = new Map();
	pt.persists = 0;
	pt.persist = () => {
		pt.persists += 1;
	};
	pt.replies = [];
	pt.reply = (m) => pt.replies.push(m);

	for (let i = 0; i < PlayerTracker.MAX_TRACKED; i++) pt.bind(`id-${i}`, `p${i}`, false);
	assert.equal(pt.tracked.size, PlayerTracker.MAX_TRACKED);

	pt.bind("one-too-many", "p", false);

	assert.equal(pt.tracked.size, PlayerTracker.MAX_TRACKED);
	assert.match(pt.replies.at(-1), /full/);
});

test("re-binding someone already tracked is not blocked by the cap", () => {
	const pt = Object.create(PlayerTracker.prototype);
	pt.tracked = new Map();
	pt.persist = () => {};
	pt.reply = () => {};

	for (let i = 0; i < PlayerTracker.MAX_TRACKED; i++) pt.bind(`id-${i}`, `p${i}`, false);
	pt.bind("id-0", "renamed", true);

	assert.equal(pt.tracked.get("id-0").trackedName, "renamed");
	assert.equal(pt.tracked.size, PlayerTracker.MAX_TRACKED);
});
