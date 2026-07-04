const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parseOnlineSet, diffOnline, classifyBmError } = require("./bmPoll.js");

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

test("classifyBmError: Cloudflare IP ban backs off 30m", () => {
	const c = classifyBmError({ response: { status: 403, data: "error code: 1006" } });
	assert.equal(c.kind, "ip-ban");
	assert.equal(c.backoffMs, 30 * 60 * 1000);
	assert.match(c.detail, /IP/);
});

test("classifyBmError: 401/403 without CF marker is auth trouble (30m)", () => {
	assert.equal(classifyBmError({ response: { status: 401, data: {} } }).kind, "auth");
	assert.equal(classifyBmError({ response: { status: 403, data: { errors: [] } } }).backoffMs, 30 * 60 * 1000);
});

test("classifyBmError: 429 honors Retry-After, else 5m", () => {
	const ra = classifyBmError({ response: { status: 429, data: {}, headers: { "retry-after": "120" } } });
	assert.equal(ra.backoffMs, 120 * 1000);
	const noRa = classifyBmError({ response: { status: 429, data: {}, headers: {} } });
	assert.equal(noRa.backoffMs, 5 * 60 * 1000);
});

test("classifyBmError: 404 is an answer, not API trouble (no backoff)", () => {
	const c = classifyBmError({ response: { status: 404, data: {} } });
	assert.equal(c.kind, "notfound");
	assert.equal(c.backoffMs, 0);
});

test("classifyBmError: network errors back off 2m", () => {
	const c = classifyBmError(new Error("socket hang up"));
	assert.equal(c.kind, "net");
	assert.equal(c.backoffMs, 2 * 60 * 1000);
});
