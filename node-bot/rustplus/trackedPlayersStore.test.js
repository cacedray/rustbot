const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	serializeTracked,
	deserializeTracked,
} = require("./trackedPlayersStore.js");

test("serialize drops runtime online state, keeps id->name", () => {
	const m = new Map([
		["123", { name: "Alice", online: true }],
		["456", { name: "Bob", online: false }],
	]);
	assert.deepEqual(serializeTracked(m), { 123: "Alice", 456: "Bob" });
});

test("serialize handles empty / non-map input", () => {
	assert.deepEqual(serializeTracked(new Map()), {});
	assert.deepEqual(serializeTracked(null), {});
	assert.deepEqual(serializeTracked(undefined), {});
	assert.deepEqual(serializeTracked({}), {}); // not a Map -> no forEach -> {}
});

test("serialize skips blank ids and tolerates missing name", () => {
	const m = new Map([
		["", { name: "Nobody" }],
		["789", {}],
		["790", null],
	]);
	assert.deepEqual(serializeTracked(m), { 789: "", 790: "" });
});

test("deserialize parses the canonical {id:name} object", () => {
	assert.deepEqual(deserializeTracked({ 123: "Alice", 456: "Bob" }), [
		{ id: "123", name: "Alice" },
		{ id: "456", name: "Bob" },
	]);
});

test("deserialize tolerates null / array / nested-object forms", () => {
	assert.deepEqual(deserializeTracked(null), []);
	assert.deepEqual(deserializeTracked(undefined), []);
	assert.deepEqual(deserializeTracked("garbage"), []);
	assert.deepEqual(
		deserializeTracked([{ id: 1, name: "A" }, { id: "", name: "skip" }, null]),
		[{ id: "1", name: "A" }],
	);
	// object whose values are {name} objects rather than strings
	assert.deepEqual(deserializeTracked({ 5: { name: "Eve" } }), [
		{ id: "5", name: "Eve" },
	]);
});

test("round-trip: serialize(in-memory) -> deserialize == durable view", () => {
	const m = new Map([
		["111", { name: "Carol", online: true }],
		["222", { name: "Dave", online: false }],
	]);
	const entries = deserializeTracked(serializeTracked(m));
	assert.deepEqual(entries, [
		{ id: "111", name: "Carol" },
		{ id: "222", name: "Dave" },
	]);
});
