const { test } = require("node:test");
const assert = require("node:assert/strict");
const { serializeGroups, deserializeGroups } = require("./trackedGroupsStore.js");

test("round-trip: in-memory groups -> stored shape -> entries", () => {
	const groups = new Map([
		[
			"F5",
			{
				x: 800.5,
				y: 912,
				members: new Map([
					["42", { name: "Peter", online: true }], // online is runtime-only
					["43", { name: "Böb", online: false }],
				]),
			},
		],
		["K10-2", { x: 1500, y: 1500, members: new Map() }],
	]);

	const stored = serializeGroups(groups);
	assert.deepEqual(stored, {
		F5: { x: 800.5, y: 912, members: { 42: "Peter", 43: "Böb" } },
		"K10-2": { x: 1500, y: 1500, members: {} },
	});

	const entries = deserializeGroups(stored);
	assert.equal(entries.length, 2);
	const f5 = entries.find((e) => e.name === "F5");
	assert.equal(f5.x, 800.5);
	assert.equal(f5.y, 912);
	assert.deepEqual(
		f5.members.sort((a, b) => a.id.localeCompare(b.id)),
		[
			{ id: "42", name: "Peter" },
			{ id: "43", name: "Böb" },
		],
	);
	assert.deepEqual(entries.find((e) => e.name === "K10-2").members, []);
});

test("deserialize tolerates null/garbage stored values (never crashes startup)", () => {
	assert.deepEqual(deserializeGroups(null), []);
	assert.deepEqual(deserializeGroups(undefined), []);
	assert.deepEqual(deserializeGroups("error code: 1006"), []);
	assert.deepEqual(deserializeGroups([1, 2, 3]), []);
	// Half-broken entries degrade per-field instead of dying.
	const entries = deserializeGroups({
		F5: { x: "800", y: null, members: { 42: 1337 } },
		G6: "not an object",
	});
	const f5 = entries.find((e) => e.name === "F5");
	assert.equal(f5.x, 800); // numeric string coerces
	assert.equal(f5.y, 0);
	assert.deepEqual(f5.members, [{ id: "42", name: "" }]); // non-string name -> ""
	assert.deepEqual(entries.find((e) => e.name === "G6").members, []);
});

test("serialize tolerates a garbage map (-> {})", () => {
	assert.deepEqual(serializeGroups(null), {});
	assert.deepEqual(serializeGroups("nope"), {});
});
