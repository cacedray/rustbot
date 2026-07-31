const test = require("node:test");
const assert = require("node:assert");
const { deviceRows, groupCount } = require("./devicesSnapshot.js");

test("no scan yet is null, not an empty list", () => {
	assert.equal(deviceRows(null, null), null);
	assert.equal(groupCount(null), null);
});

test("rows carry kind, group membership and live state", () => {
	const states = [
		{ id: 101, name: "main gate", type: 1, payload: { value: true } },
		{ id: 102, name: "turrets", type: 1, payload: { value: false } },
		{ id: 103, name: "alarm-103", type: 2, payload: {} },
		{ id: 104, name: "core tc", type: 3, payload: { items: [] } },
	];
	const groups = { base: { devices: ["101"], on: true }, defense: { devices: [102], on: false } };

	const rows = deviceRows(states, groups);
	assert.deepEqual(rows[0], { id: "101", name: "main gate", kind: "switch", group: "base", state: "on" });
	assert.deepEqual(rows[1], { id: "102", name: "turrets", kind: "switch", group: "defense", state: "off" });
	assert.deepEqual(rows[2], { id: "103", name: "alarm-103", kind: "alarm", group: null, state: "armed" });
	assert.deepEqual(rows[3], { id: "104", name: "core tc", kind: "monitor", group: null, state: "ok" });
	assert.equal(groupCount(groups), 2);
});

test("destroyed devices drop out and silent payloads read unknown", () => {
	const rows = deviceRows(
		[
			{ id: 1, name: "gone", type: 1, notFound: true },
			{ id: 2, name: "quiet switch", type: 1, payload: null },
			{ id: 3, name: "mystery", type: 9, payload: {} },
		],
		null,
	);
	assert.equal(rows.length, 2);
	assert.deepEqual(rows[0], { id: "2", name: "quiet switch", kind: "switch", group: null, state: "unknown" });
	assert.deepEqual(rows[1], { id: "3", name: "mystery", kind: "device", group: null, state: "unknown" });
});

test("a device in two groups reports the deduped one", () => {
	// dedupeMembership keeps the first group a device appears in.
	const rows = deviceRows(
		[{ id: 7, name: "door", type: 1, payload: { value: true } }],
		{ a: { devices: ["7"], on: true }, b: { devices: ["7"], on: false } },
	);
	assert.equal(rows[0].group, "a");
	assert.equal(groupCount({ a: { devices: ["7"] }, b: { devices: ["7"] } }), 2);
});
