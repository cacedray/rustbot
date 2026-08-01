const test = require("node:test");
const assert = require("node:assert");
const { requireGatewayKey, matches, MIN_LENGTH } = require("./gatewayKey.js");

// The gateway holds the BattleMetrics token, spends a budget shared by every
// tenant, and serves the whole ledger at /stats — and it took no credential at
// all. The port is not published, but this project's own threat model (the
// reason BOT_CONTROL_KEY exists) says inside the compose network is not a
// security boundary.

test("a missing or too-short key is refused rather than defaulted", () => {
	assert.throws(() => requireGatewayKey({}), /BM_GATEWAY_KEY is unset/);
	assert.throws(() => requireGatewayKey({ BM_GATEWAY_KEY: "" }), /unset/);
	assert.throws(() => requireGatewayKey({ BM_GATEWAY_KEY: "x".repeat(MIN_LENGTH - 1) }), /shorter/);
});

test("a real key is accepted", () => {
	const key = "x".repeat(MIN_LENGTH);
	assert.strictEqual(requireGatewayKey({ BM_GATEWAY_KEY: key }), key);
});

test("comparison rejects everything that is not the key", () => {
	assert.strictEqual(matches("secret-value-here", "secret-value-here"), true);
	assert.strictEqual(matches("secret-value-heri", "secret-value-here"), false);
	assert.strictEqual(matches("short", "secret-value-here"), false, "length mismatch must not throw");
	assert.strictEqual(matches("", "secret-value-here"), false);
	assert.strictEqual(matches(undefined, "secret-value-here"), false);
	assert.strictEqual(matches(null, "secret-value-here"), false);
});
