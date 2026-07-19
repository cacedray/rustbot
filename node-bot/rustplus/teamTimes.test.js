const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	stepTeamTimes,
	renderTeamTimesEvent,
	fmtDur,
	AFK_AFTER_MS,
} = require("./teamTimes.js");

const member = (steamId, over = {}) => ({
	steamId,
	name: `p${steamId}`,
	isOnline: true,
	isAlive: true,
	x: 100,
	y: 100,
	...over,
});

const MIN = 60 * 1000;

test("baseline pass adopts everyone silently, enabled or not", () => {
	const members = [member(1), member(2, { isOnline: false })];
	const on = stepTeamTimes(null, members, 0, true);
	assert.deepEqual(on.events, []);
	assert.equal(on.nextState.size, 2);
	const off = stepTeamTimes(null, members, 0, false);
	assert.deepEqual(off.events, []);
});

test("offline -> online announces; online -> offline carries the session length", () => {
	let { nextState } = stepTeamTimes(null, [member(1, { isOnline: false })], 0, true);
	let r = stepTeamTimes(nextState, [member(1)], 10 * MIN, true);
	assert.deepEqual(r.events, [{ kind: "online", name: "p1" }]);

	// 2h10m later they log off.
	r = stepTeamTimes(r.nextState, [member(1, { isOnline: false })], 140 * MIN, true);
	assert.equal(r.events.length, 1);
	assert.equal(r.events[0].kind, "offline");
	assert.equal(r.events[0].onlineMs, 130 * MIN);
	assert.equal(
		renderTeamTimesEvent(r.events[0]),
		"p1 is now offline (was online for 2h10m)",
	);
});

test("no movement for 5 minutes announces AFK once, not every poll", () => {
	let { nextState } = stepTeamTimes(null, [member(1)], 0, true);
	// 4m59s: still quiet.
	let r = stepTeamTimes(nextState, [member(1)], AFK_AFTER_MS - 1000, true);
	assert.deepEqual(r.events, []);
	// Threshold crossed.
	r = stepTeamTimes(r.nextState, [member(1)], AFK_AFTER_MS, true);
	assert.deepEqual(r.events, [{ kind: "afk", name: "p1", afkMs: AFK_AFTER_MS }]);
	// Still idle: no repeat.
	r = stepTeamTimes(r.nextState, [member(1)], AFK_AFTER_MS + 5 * MIN, true);
	assert.deepEqual(r.events, []);
});

test("movement after an announced AFK reports the WHOLE idle spell", () => {
	let { nextState } = stepTeamTimes(null, [member(1)], 0, true);
	let r = stepTeamTimes(nextState, [member(1)], AFK_AFTER_MS, true); // afk announced
	r = stepTeamTimes(r.nextState, [member(1, { x: 500 })], 35 * MIN, true);
	assert.deepEqual(r.events, [{ kind: "back", name: "p1", afkMs: 35 * MIN }]);
	assert.equal(renderTeamTimesEvent(r.events[0]), "p1 is back after 35m AFK");
});

test("sub-epsilon jitter is not movement; a real step is", () => {
	let { nextState } = stepTeamTimes(null, [member(1)], 0, true);
	// 0.5 units of jitter for 5 minutes: still AFK.
	let r = stepTeamTimes(nextState, [member(1, { x: 100.5 })], AFK_AFTER_MS, true);
	assert.equal(r.events[0]?.kind, "afk");
	// A 3-unit step is movement.
	r = stepTeamTimes(r.nextState, [member(1, { x: 103.5 })], AFK_AFTER_MS + MIN, true);
	assert.equal(r.events[0]?.kind, "back");
});

test("disabled: transitions tracked silently, and the AFK latch stays unset", () => {
	let { nextState } = stepTeamTimes(null, [member(1, { isOnline: false })], 0, false);
	let r = stepTeamTimes(nextState, [member(1)], MIN, false); // logs in, silent
	assert.deepEqual(r.events, []);
	// Idle way past the threshold while disabled: nothing announced...
	r = stepTeamTimes(r.nextState, [member(1)], 40 * MIN, false);
	assert.deepEqual(r.events, []);
	// ...but the moment it's enabled, the full idle time is reported.
	r = stepTeamTimes(r.nextState, [member(1)], 41 * MIN, true);
	assert.deepEqual(r.events, [{ kind: "afk", name: "p1", afkMs: 40 * MIN }]);
});

test("dead players are never AFK; respawn movement doesn't false-announce 'back'", () => {
	let { nextState } = stepTeamTimes(null, [member(1)], 0, true);
	let r = stepTeamTimes(nextState, [member(1, { isAlive: false })], AFK_AFTER_MS * 3, true);
	assert.deepEqual(r.events, [], "a corpse not moving is not AFK");
	// Respawn across the map: position jump but no afk was announced.
	r = stepTeamTimes(r.nextState, [member(1, { x: 900, y: 900 })], AFK_AFTER_MS * 3 + MIN, true);
	assert.deepEqual(r.events, []);
});

test("going offline clears an announced AFK spell (offline line is enough)", () => {
	let { nextState } = stepTeamTimes(null, [member(1)], 0, true);
	let r = stepTeamTimes(nextState, [member(1)], AFK_AFTER_MS, true); // afk announced
	r = stepTeamTimes(r.nextState, [member(1, { isOnline: false })], AFK_AFTER_MS + MIN, true);
	assert.deepEqual(r.events.map((e) => e.kind), ["offline"]);
	// Coming back online later starts fresh — no stale "back from AFK".
	r = stepTeamTimes(r.nextState, [member(1)], AFK_AFTER_MS + 10 * MIN, true);
	assert.deepEqual(r.events.map((e) => e.kind), ["online"]);
});

test("a teammate who left the team drops out of the state", () => {
	let { nextState } = stepTeamTimes(null, [member(1), member(2)], 0, true);
	const r = stepTeamTimes(nextState, [member(1)], MIN, true);
	assert.equal(r.nextState.size, 1);
	assert.deepEqual(r.events, [], "leaving the team is a roster change, not a connection change");
});

test("fmtDur: hours pad minutes, short spells stay simple", () => {
	assert.equal(fmtDur(130 * MIN), "2h10m");
	assert.equal(fmtDur(60 * MIN), "1h00m");
	assert.equal(fmtDur(35 * MIN), "35m");
	assert.equal(fmtDur(30 * 1000), "under a minute");
});
