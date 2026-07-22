const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	findGroupByName,
	classifyGroupCreate,
	classifyGroupAdd,
	classifyGroupToggle,
	classifyGroupSet,
	dedupeMembership,
} = require("./deviceGroups.js");

const devices = { 100: "door", 200: "Heli Lights", 300: "pump" };

test("classifyGroupCreate: valid names create an empty OFF group", () => {
	const r = classifyGroupCreate({}, "base");
	assert.equal(r.kind, "ok");
	assert.deepEqual(r.groups, { base: { devices: [], on: false } });
});

test("classifyGroupCreate rejects junk names and duplicates (case-insensitive)", () => {
	assert.equal(classifyGroupCreate({}, "my base").kind, "invalid-name");
	assert.equal(classifyGroupCreate({}, "").kind, "invalid-name");
	assert.equal(classifyGroupCreate({}, "a".repeat(21)).kind, "invalid-name");
	const groups = { Base: { devices: [], on: false } };
	const dup = classifyGroupCreate(groups, "base");
	assert.equal(dup.kind, "exists");
	assert.equal(dup.existingName, "Base");
});

test("classifyGroupAdd: resolves group + device case-insensitively, appends id", () => {
	const groups = { base: { devices: ["100"], on: true } };
	const r = classifyGroupAdd(groups, devices, "BASE", "heli lights");
	assert.equal(r.kind, "ok");
	assert.equal(r.groupName, "base");
	assert.equal(r.device.name, "Heli Lights");
	assert.deepEqual(r.groups.base.devices, ["100", "200"]);
	assert.equal(r.groups.base.on, true, "group state untouched by adding");
});

test("classifyGroupAdd: unknown group / device / duplicate member", () => {
	const groups = { base: { devices: ["100"], on: false } };
	assert.equal(classifyGroupAdd(groups, devices, "nope", "door").kind, "no-group");
	assert.equal(classifyGroupAdd(groups, devices, "base", "nope").kind, "no-device");
	const dup = classifyGroupAdd(groups, devices, "base", "door");
	assert.equal(dup.kind, "already");
});

test("classifyGroupToggle flips the GROUP state and reports the target state", () => {
	const groups = { base: { devices: ["100", "200"], on: false } };
	const r = classifyGroupToggle(groups, "base");
	assert.equal(r.kind, "ok");
	assert.equal(r.newState, true);
	assert.deepEqual(r.members, ["100", "200"]);
	assert.equal(r.groups.base.on, true);

	// Toggle again from the updated map -> everything OFF.
	const r2 = classifyGroupToggle(r.groups, "base");
	assert.equal(r2.newState, false);
	assert.equal(r2.groups.base.on, false);
});

test("classifyGroupToggle: unknown group and empty group", () => {
	assert.equal(classifyGroupToggle({}, "base").kind, "no-group");
	const r = classifyGroupToggle({ base: { devices: [], on: false } }, "base");
	assert.equal(r.kind, "empty");
	assert.equal(r.groupName, "base");
});

test("findGroupByName: exact beats case-insensitive; null maps are safe", () => {
	const groups = { Base: { devices: [], on: false }, base: { devices: ["1"], on: true } };
	assert.equal(findGroupByName(groups, "base").name, "base");
	assert.equal(findGroupByName(groups, "BASE").name, "Base");
	assert.equal(findGroupByName(null, "x"), null);
});

// --- dashboard group toggle: explicit target, not a flip ---

test("classifyGroupSet drives to the state asked for, however the group sits", () => {
	const groups = { base: { devices: [1, 2], on: true } };
	// Already on, asked for on: still "ok", still SETS members (that's what
	// converges a group whose switches drifted apart) — but does NOT invert.
	const same = classifyGroupSet(groups, "base", true);
	assert.equal(same.kind, "ok");
	assert.equal(same.newState, true);
	assert.deepEqual(same.groups.base, { devices: [1, 2], on: true });

	const off = classifyGroupSet(groups, "base", false);
	assert.equal(off.newState, false);
	assert.deepEqual(off.members, [1, 2]);
	assert.equal(groups.base.on, true, "input is not mutated");
});

test("classifyGroupSet rejects the same cases as the toggle", () => {
	assert.equal(classifyGroupSet({}, "nope", true).kind, "no-group");
	const empty = classifyGroupSet({ base: { devices: [], on: false } }, "base", true);
	assert.equal(empty.kind, "empty");
});

test("classifyGroupToggle still flips, and matches set() on the result", () => {
	const groups = { base: { devices: [7], on: false } };
	const flipped = classifyGroupToggle(groups, "base");
	assert.equal(flipped.newState, true);
	assert.deepEqual(flipped, classifyGroupSet(groups, "base", true));
});

// --- one device, one group ---

test("gadd MOVES a device that already belongs to another group", () => {
	const groups = {
		base: { devices: ["1", "2"], on: true },
		outer: { devices: ["3"], on: false },
	};
	const devices = { 2: "door" }; // the registry is id -> name
	const r = classifyGroupAdd(groups, devices, "outer", "door");
	assert.equal(r.kind, "ok");
	assert.equal(r.movedFrom, "base", "reply can name where it came from");
	assert.deepEqual(r.groups.outer.devices, ["3", "2"]);
	assert.deepEqual(r.groups.base.devices, ["1"], "gone from the old group");
	assert.equal(r.groups.base.on, true, "the old group keeps its own state");
	assert.deepEqual(groups.base.devices, ["1", "2"], "input is not mutated");
});

test("gadd into the group it's already in stays a no-op", () => {
	const groups = { base: { devices: ["1"], on: false } };
	const r = classifyGroupAdd(groups, { 1: "door" }, "base", "door");
	assert.equal(r.kind, "already");
});

test("dedupeMembership keeps the first claim and leaves states alone", () => {
	assert.deepEqual(
		dedupeMembership({
			base: { devices: [1, 2], on: true },
			outer: { devices: [2, 3], on: false },
		}),
		{
			base: { devices: ["1", "2"], on: true },
			outer: { devices: ["3"], on: false },
		},
	);
});
