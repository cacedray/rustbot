const { test } = require("node:test");
const assert = require("node:assert/strict");
const { diffTeamPresence } = require("./teamPresence.js");

const m = (steamId, name, isOnline) => ({ steamId, name, isOnline });

test("online/offline transitions are detected", () => {
	const prev = [m("1", "Nils", false), m("2", "Marlo", true), m("3", "logan", true)];
	const curr = [m("1", "Nils", true), m("2", "Marlo", false), m("3", "logan", true)];
	assert.deepEqual(diffTeamPresence(prev, curr), {
		joined: ["Nils"],
		left: ["Marlo"],
	});
});

test("no transitions -> nothing announced", () => {
	const same = [m("1", "Nils", true), m("2", "Marlo", false)];
	assert.deepEqual(diffTeamPresence(same, same), { joined: [], left: [] });
});

test("brand-new team member announces only when arriving online", () => {
	const prev = [m("1", "Nils", true)];
	assert.deepEqual(diffTeamPresence(prev, [...prev, m("9", "fresh", true)]), {
		joined: ["fresh"],
		left: [],
	});
	assert.deepEqual(diffTeamPresence(prev, [...prev, m("9", "fresh", false)]), {
		joined: [],
		left: [],
	});
});

test("leaving the TEAM is not a connection change", () => {
	const prev = [m("1", "Nils", true), m("2", "Marlo", true)];
	const curr = [m("1", "Nils", true)];
	assert.deepEqual(diffTeamPresence(prev, curr), { joined: [], left: [] });
});

test("steamIds compare via toString (protobuf Longs aren't strings)", () => {
	const long = (v) => ({ toString: () => v });
	const prev = [{ steamId: long("76561"), name: "Nils", isOnline: false }];
	const curr = [{ steamId: long("76561"), name: "Nils", isOnline: true }];
	assert.deepEqual(diffTeamPresence(prev, curr), { joined: ["Nils"], left: [] });
});

test("empty/missing snapshots are safe", () => {
	assert.deepEqual(diffTeamPresence(null, null), { joined: [], left: [] });
	assert.deepEqual(diffTeamPresence([], [m("1", "Nils", true)]), {
		joined: ["Nils"],
		left: [],
	});
});
