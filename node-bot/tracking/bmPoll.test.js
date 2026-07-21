const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	parseOnlineMap,
	matchRosterName,
	diffOnlineNamed,
	parsePlayerSearch,
} = require("./bmPoll.js");

test("parseOnlineMap: id -> current name from include=player", () => {
	const map = parseOnlineMap({
		data: { id: "S1", type: "server" },
		included: [
			{ type: "player", id: 123, attributes: { name: "Alice" } },
			{ type: "player", id: "456", attributes: { name: "Böb" } },
			{ type: "identifier", id: "999" }, // other include types are ignored
		],
	});
	assert.equal(map.get("123"), "Alice");
	assert.equal(map.get("456"), "Böb"); // ids are strings; name kept verbatim
	assert.equal(map.has("999"), false);
	assert.equal(map.size, 2);
});

test("parseOnlineMap: empty roster is a valid (empty) map", () => {
	assert.equal(parseOnlineMap({ data: {}, included: [] }).size, 0);
});

test("parseOnlineMap: unexpected shapes -> null, never 'everyone offline'", () => {
	assert.equal(parseOnlineMap(null), null);
	assert.equal(parseOnlineMap({}), null);
	assert.equal(parseOnlineMap({ data: {} }), null); // no included array
	assert.equal(parseOnlineMap("error code: 1006"), null); // CF ban HTML, not JSON data
});

test("matchRosterName: exact (case-insensitive) match wins over substring", () => {
	const roster = new Map([
		["1", "Peter"],
		["2", "Peterson"],
		["3", "peter"],
	]);
	// Two exact ci matches (Peter, peter), Peterson is only a substring -> excluded.
	const m = matchRosterName(roster, "PETER");
	assert.deepEqual(m.map((x) => x.id).sort(), ["1", "3"]);
});

test("matchRosterName: falls back to substring only when no exact match", () => {
	const roster = new Map([
		["1", "xX_peter_Xx"],
		["2", "Alice"],
	]);
	assert.deepEqual(matchRosterName(roster, "peter"), [{ id: "1", name: "xX_peter_Xx" }]);
	assert.deepEqual(matchRosterName(roster, "nobody"), []);
	assert.deepEqual(matchRosterName(roster, ""), []);
	assert.deepEqual(matchRosterName(null, "peter"), []);
});

test("diffOnlineNamed: announces joins/leaves, updates state, ignores no-ops", () => {
	const tracked = new Map([
		["1", { trackedName: "Alice", lastName: "Alice", online: false }],
		["2", { trackedName: "Bob", lastName: "Bob", online: true }],
		["3", { trackedName: "Carol", lastName: "Carol", online: true }],
	]);
	const roster = new Map([
		["1", "Alice"],
		["3", "Carol"],
	]);
	const transitions = diffOnlineNamed(tracked, roster);
	assert.deepEqual(transitions, [
		{ id: "1", trackedName: "Alice", currentName: "Alice", online: true }, // joined
		{ id: "2", trackedName: "Bob", currentName: "Bob", online: false }, // left (absent)
	]);
	assert.equal(tracked.get("1").online, true);
	assert.equal(tracked.get("2").online, false);
	assert.equal(tracked.get("3").online, true);
	// Second diff against the same roster: nothing new.
	assert.deepEqual(diffOnlineNamed(tracked, roster), []);
});

test("diffOnlineNamed: a rename is captured; join/leave surface the current name", () => {
	const tracked = new Map([
		["7", { trackedName: "peter", lastName: "peter", online: false }],
	]);
	// Comes online under a NEW name.
	const joined = diffOnlineNamed(tracked, new Map([["7", "Hans"]]));
	assert.deepEqual(joined, [
		{ id: "7", trackedName: "peter", currentName: "Hans", online: true },
	]);
	assert.equal(tracked.get("7").lastName, "Hans", "lastName refreshed from roster");

	// Renames again WHILE staying online (no transition) — lastName still tracks it.
	assert.deepEqual(diffOnlineNamed(tracked, new Map([["7", "Klaus"]])), []);
	assert.equal(tracked.get("7").lastName, "Klaus");

	// Now leaves: the freshest known name is used (they're gone from the roster).
	const left = diffOnlineNamed(tracked, new Map());
	assert.deepEqual(left, [
		{ id: "7", trackedName: "peter", currentName: "Klaus", online: false },
	]);
});

test("parsePlayerSearch: players from a /players search body, ids as strings", () => {
	const list = parsePlayerSearch({
		data: [
			{ type: "player", id: 123, attributes: { name: "Alice" } },
			{ type: "player", id: "456", attributes: { name: "Böb" } },
			{ type: "server", id: "999" }, // other types ignored
		],
	});
	assert.deepEqual(list, [
		{ id: "123", name: "Alice" },
		{ id: "456", name: "Böb" },
	]);
});

test("parsePlayerSearch: empty result is a valid (empty) list", () => {
	assert.deepEqual(parsePlayerSearch({ data: [] }), []);
});

test("parsePlayerSearch: unexpected shapes -> null, never 'nobody found'", () => {
	assert.equal(parsePlayerSearch(null), null);
	assert.equal(parsePlayerSearch({}), null);
	assert.equal(parsePlayerSearch({ data: {} }), null);
	assert.equal(parsePlayerSearch("error code: 1006"), null);
});

// Error classification (ip-ban / auth / 429 / net backoff) moved into the
// bm-gateway with the rest of the BattleMetrics egress — its semantics are
// locked in bm-gateway/lib/breaker.test.js.
