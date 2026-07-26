const { test } = require("node:test");
const assert = require("node:assert/strict");
const { requireControlKey, matches, HEADER } = require("./controlKey.js");

// The control surface can start/stop any tenant's bot, inject chat under any
// sender name and toggle smart devices, so "no key configured" must be a refusal
// to start rather than a quiet fallback to the open behaviour this replaces.

function withEnv(value, fn) {
	const previous = process.env.BOT_CONTROL_KEY;
	if (value === undefined) delete process.env.BOT_CONTROL_KEY;
	else process.env.BOT_CONTROL_KEY = value;
	try {
		fn();
	} finally {
		if (previous === undefined) delete process.env.BOT_CONTROL_KEY;
		else process.env.BOT_CONTROL_KEY = previous;
	}
}

test("requireControlKey refuses an unset key", () => {
	withEnv(undefined, () => {
		assert.throws(() => requireControlKey(), /BOT_CONTROL_KEY is unset/);
	});
});

test("requireControlKey refuses a too-short key", () => {
	withEnv("short", () => {
		assert.throws(() => requireControlKey(), /BOT_CONTROL_KEY is unset or shorter/);
	});
});

test("requireControlKey returns a usable key", () => {
	withEnv("0123456789abcdef0123", () => {
		assert.equal(requireControlKey(), "0123456789abcdef0123");
	});
});

test("matches accepts only the exact key", () => {
	const key = "0123456789abcdef0123";

	assert.equal(matches(key, key), true);
	assert.equal(matches("0123456789abcdef0124", key), false, "one byte off");
	assert.equal(matches(key + "x", key), false, "longer");
	assert.equal(matches(key.slice(0, -1), key), false, "shorter");
});

test("matches rejects a missing header without throwing", () => {
	// express returns undefined for an absent header; that must read as "no", not
	// blow up inside the middleware.
	const key = "0123456789abcdef0123";

	assert.equal(matches(undefined, key), false);
	assert.equal(matches(null, key), false);
	assert.equal(matches("", key), false);
});

test("the header name is lowercase, as node delivers it", () => {
	// StatusSocket reads info.req.headers[HEADER] directly, and node lowercases
	// every incoming header name — a capitalised constant would silently never match.
	assert.equal(HEADER, HEADER.toLowerCase());
});
