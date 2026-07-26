const test = require("node:test");
const assert = require("node:assert/strict");
const {
	stepTeamLastOnline,
	serializeTeamLastOnline,
	deserializeTeamLastOnline,
} = require("./teamLastOnline.js");

const NOW = 1_753_500_000_000;

const member = (id, isOnline) => ({ steamId: id, isOnline });

test("online members stamp now, offline members keep their old stamp", () => {
	const prev = new Map([
		["1", NOW - 5000],
		["2", NOW - 86_400_000],
	]);
	const { map } = stepTeamLastOnline(
		prev,
		new Set(["1"]),
		[member("1", true), member("2", false)],
		NOW,
	);
	assert.equal(map.get("1"), NOW);
	assert.equal(map.get("2"), NOW - 86_400_000);
});

test("a member never seen online stays absent (no made-up stamp)", () => {
	const { map } = stepTeamLastOnline(null, null, [member("1", false)], NOW);
	assert.equal(map.has("1"), false);
});

test("ex-teammates are pruned from the map", () => {
	const prev = new Map([
		["1", NOW - 1000],
		["gone", NOW - 2000],
	]);
	const { map } = stepTeamLastOnline(prev, new Set(), [member("1", false)], NOW);
	assert.deepEqual([...map.keys()], ["1"]);
});

test("wentOffline flags an observed online->offline transition, not the baseline", () => {
	// Baseline pass: someone is already offline — nothing "went" offline.
	const first = stepTeamLastOnline(null, null, [member("1", false)], NOW);
	assert.equal(first.wentOffline, false);

	// Online pass, then the flip.
	const on = stepTeamLastOnline(first.map, first.onlineIds, [member("1", true)], NOW + 1000);
	assert.equal(on.wentOffline, false);
	const off = stepTeamLastOnline(on.map, on.onlineIds, [member("1", false)], NOW + 2000);
	assert.equal(off.wentOffline, true);
	// The stamp froze at the last pass that saw them online.
	assert.equal(off.map.get("1"), NOW + 1000);
});

test("an online member leaving the team also counts as wentOffline", () => {
	const on = stepTeamLastOnline(null, null, [member("1", true)], NOW);
	const gone = stepTeamLastOnline(on.map, on.onlineIds, [], NOW + 1000);
	assert.equal(gone.wentOffline, true);
});

test("serialize/deserialize round-trips and drops garbage", () => {
	const map = new Map([
		["1", NOW],
		["2", 0], // never -> dropped
	]);
	assert.deepEqual(serializeTeamLastOnline(map), { 1: NOW });
	const back = deserializeTeamLastOnline({ 1: NOW, bad: "x" });
	assert.equal(back.get("1"), NOW);
	assert.equal(back.has("bad"), false);
	// Legacy/garbage stored values load as empty, never crash.
	assert.equal(deserializeTeamLastOnline(null).size, 0);
	assert.equal(deserializeTeamLastOnline("junk").size, 0);
	assert.equal(deserializeTeamLastOnline([1, 2]).size, 0);
});
