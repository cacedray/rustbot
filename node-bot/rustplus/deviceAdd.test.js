const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	stripQuotes,
	findDeviceByName,
	classifyDeviceAdd,
} = require("./deviceAdd.js");

test("stripQuotes removes surrounding quotes only", () => {
	assert.equal(stripQuotes('"tc"'), "tc");
	assert.equal(stripQuotes("'heli'"), "heli");
	assert.equal(stripQuotes("plain"), "plain");
	assert.equal(stripQuotes('"12345"'), "12345");
	assert.equal(stripQuotes(""), "");
	assert.equal(stripQuotes(null), "");
	assert.equal(stripQuotes('do"or'), 'do"or'); // inner quotes untouched
});

test("findDeviceByName: exact match wins over case-insensitive", () => {
	const devices = { 1: "Heli", 2: "heli" };
	assert.deepEqual(findDeviceByName(devices, "heli"), { id: "2", name: "heli" });
	assert.deepEqual(findDeviceByName(devices, "Heli"), { id: "1", name: "Heli" });
});

test("findDeviceByName: case-insensitive fallback and misses", () => {
	const devices = { 7: "Garage" };
	assert.deepEqual(findDeviceByName(devices, "garage"), { id: "7", name: "Garage" });
	assert.equal(findDeviceByName(devices, "door"), null);
	assert.equal(findDeviceByName(null, "door"), null);
	assert.equal(findDeviceByName({}, "door"), null);
});

test("classifyDeviceAdd rejects non-numeric ids", () => {
	assert.deepEqual(classifyDeviceAdd({}, "tc", "abc"), { kind: "invalid-id" });
	assert.deepEqual(classifyDeviceAdd({}, "tc", "12a"), { kind: "invalid-id" });
	assert.deepEqual(classifyDeviceAdd({}, "tc", ""), { kind: "invalid-id" });
	assert.deepEqual(classifyDeviceAdd({}, "tc", "-5"), { kind: "invalid-id" });
});

test("classifyDeviceAdd: name already used by another id is a conflict", () => {
	const devices = { 100: "tc" };
	assert.deepEqual(classifyDeviceAdd(devices, "tc", "200"), {
		kind: "conflict",
		existingId: "100",
		existingName: "tc",
	});
	// case-insensitive: "TC" would shadow "tc" for !toggle, so it conflicts too
	assert.deepEqual(classifyDeviceAdd(devices, "TC", "200"), {
		kind: "conflict",
		existingId: "100",
		existingName: "tc",
	});
});

test("classifyDeviceAdd: exact same pair is unchanged", () => {
	assert.deepEqual(classifyDeviceAdd({ 100: "tc" }, "tc", "100"), {
		kind: "unchanged",
	});
});

test("classifyDeviceAdd: same id under a new name is a rename", () => {
	assert.deepEqual(classifyDeviceAdd({ 100: "tc" }, "main-tc", "100"), {
		kind: "rename",
		oldName: "tc",
	});
	// pure case change of the same device is a rename, not a conflict
	assert.deepEqual(classifyDeviceAdd({ 100: "tc" }, "TC", "100"), {
		kind: "rename",
		oldName: "tc",
	});
});

test("classifyDeviceAdd: fresh name+id is new (empty or missing map too)", () => {
	assert.deepEqual(classifyDeviceAdd({ 100: "tc" }, "door", "200"), { kind: "new" });
	assert.deepEqual(classifyDeviceAdd(null, "door", "200"), { kind: "new" });
	assert.deepEqual(classifyDeviceAdd(undefined, "door", "200"), { kind: "new" });
});
