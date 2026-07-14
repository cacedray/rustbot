const test = require("node:test");
const assert = require("node:assert");
const {
	reconnectDelay,
	formatDuration,
	BASE_MS,
	MAX_MS,
} = require("./reconnectPolicy.js");

test("reconnectDelay: first dials are prompt", () => {
	assert.strictEqual(reconnectDelay(0), BASE_MS);
	assert.strictEqual(reconnectDelay(1), BASE_MS);
});

test("reconnectDelay: doubles, then caps", () => {
	assert.strictEqual(reconnectDelay(2), 10000);
	assert.strictEqual(reconnectDelay(3), 20000);
	assert.strictEqual(reconnectDelay(4), 40000);
	assert.strictEqual(reconnectDelay(5), MAX_MS);
	assert.strictEqual(reconnectDelay(50), MAX_MS, "never grows past the ceiling");
});

test("reconnectDelay: tolerates junk", () => {
	assert.strictEqual(reconnectDelay(undefined), BASE_MS);
	assert.strictEqual(reconnectDelay(-3), BASE_MS);
});

// The whole point of the backoff: the game servers restart daily for ~5 minutes, and
// the old fixed-5s loop spent that on ~60 dials and ~120 log lines.
test("a 5-minute outage costs ~10 dials, not ~60", () => {
	let elapsed = 0;
	let dials = 0;
	while (elapsed < 5 * 60 * 1000) {
		elapsed += reconnectDelay(dials);
		dials++;
	}
	assert.ok(dials <= 12, `expected <=12 dials in a 5m outage, got ${dials}`);
	assert.ok(dials >= 6, `expected >=6 dials in a 5m outage, got ${dials}`);
});

// A reconnect must never be delayed by more than the ceiling, however long the outage:
// the bot has to come back promptly once the server does.
test("recovery latency is bounded by the ceiling", () => {
	assert.strictEqual(reconnectDelay(1000), MAX_MS);
});

test("formatDuration reads at a glance", () => {
	assert.strictEqual(formatDuration(0), "0s");
	assert.strictEqual(formatDuration(45_000), "45s");
	assert.strictEqual(formatDuration(294_000), "4m54s");
	assert.strictEqual(formatDuration(3_720_000), "1h02m");
	assert.strictEqual(formatDuration(-5), "0s");
});
