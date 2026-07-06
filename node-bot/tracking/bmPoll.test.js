const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parseOnlineSet, diffOnline } = require("./bmPoll.js");

test("parseOnlineSet: extracts online player ids from include=player", () => {
	const set = parseOnlineSet({
		data: { id: "S1", type: "server" },
		included: [
			{ type: "player", id: 123, attributes: { name: "A" } },
			{ type: "player", id: "456", attributes: { name: "B" } },
			{ type: "identifier", id: "999" }, // other include types are ignored
		],
	});
	assert.deepEqual([...set].sort(), ["123", "456"]);
});

test("parseOnlineSet: empty roster is a valid (empty) set", () => {
	assert.equal(parseOnlineSet({ data: {}, included: [] }).size, 0);
});

test("parseOnlineSet: unexpected shapes -> null, never 'everyone offline'", () => {
	assert.equal(parseOnlineSet(null), null);
	assert.equal(parseOnlineSet({}), null);
	assert.equal(parseOnlineSet({ data: {} }), null); // no included array
	assert.equal(parseOnlineSet("error code: 1006"), null);
});

test("diffOnline: announces joins and leaves, updates state, ignores no-ops", () => {
	const tracked = new Map([
		["1", { name: "Alice", online: false }],
		["2", { name: "Bob", online: true }],
		["3", { name: "Carol", online: true }],
	]);
	const transitions = diffOnline(tracked, new Set(["1", "3"]));
	assert.deepEqual(transitions, [
		{ id: "1", name: "Alice", online: true }, // joined
		{ id: "2", name: "Bob", online: false }, // left (absent from roster)
	]);
	assert.equal(tracked.get("1").online, true);
	assert.equal(tracked.get("2").online, false);
	assert.equal(tracked.get("3").online, true);
	// Second diff against the same roster: nothing new.
	assert.deepEqual(diffOnline(tracked, new Set(["1", "3"])), []);
});

// Error classification (ip-ban / auth / 429 / net backoff) moved into the
// bm-gateway with the rest of the BattleMetrics egress — its semantics are
// locked in bm-gateway/lib/breaker.test.js.
