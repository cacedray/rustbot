const test = require("node:test");
const assert = require("node:assert");
const {
	reconnectDelay,
	baseDelay,
	formatDuration,
	BASE_MS,
	MAX_MS,
	JITTER,
} = require("./reconnectPolicy.js");

// 0.5 is the midpoint of the jitter range, i.e. "no spread" — use it wherever an
// exact schedule is the thing under test.
const noJitter = () => 0.5;

test("reconnectDelay: first dials are prompt", () => {
	assert.strictEqual(reconnectDelay(0, noJitter), BASE_MS);
	assert.strictEqual(reconnectDelay(1, noJitter), BASE_MS);
});

test("reconnectDelay: doubles, then caps", () => {
	assert.strictEqual(reconnectDelay(2, noJitter), 10000);
	assert.strictEqual(reconnectDelay(3, noJitter), 20000);
	assert.strictEqual(reconnectDelay(4, noJitter), 40000);
	assert.strictEqual(reconnectDelay(5, noJitter), MAX_MS);
	assert.strictEqual(reconnectDelay(50, noJitter), MAX_MS, "never grows past the ceiling");
});

test("reconnectDelay: tolerates junk", () => {
	assert.strictEqual(reconnectDelay(undefined, noJitter), BASE_MS);
	assert.strictEqual(reconnectDelay(-3, noJitter), BASE_MS);
});

// Every bot on one game server drops at the same instant when it restarts and
// counts the same attempts, so without spread they redial in lockstep — into a
// shared per-IP token bucket, which is what turns the recovery into the thing
// that extends the outage.
test("reconnectDelay: spreads dials either side of the base delay", () => {
	assert.strictEqual(reconnectDelay(3, () => 0), Math.round(20000 * (1 - JITTER)), "floor");
	assert.strictEqual(reconnectDelay(3, () => 1), Math.round(20000 * (1 + JITTER)), "ceiling");
	assert.strictEqual(reconnectDelay(3, () => 0.5), 20000, "midpoint is the base delay");
});

test("reconnectDelay: the spread is bounded, so recovery stays prompt", () => {
	// A run of real draws must never stray outside ±JITTER of the base — an
	// unbounded jitter would trade lockstep for unpredictable recovery latency.
	for (let i = 0; i < 500; i++) {
		const delay = reconnectDelay(2);
		assert.ok(
			delay >= baseDelay(2) * (1 - JITTER) - 1 && delay <= baseDelay(2) * (1 + JITTER) + 1,
			`delay ${delay} outside the jitter band`,
		);
	}
});

test("reconnectDelay: real draws actually differ", () => {
	// The point of the change: two bots asking at the same attempt count must not
	// get the same answer. (500 draws over a continuous range — a collision-only
	// result would mean the jitter isn't wired up.)
	const seen = new Set();
	for (let i = 0; i < 500; i++) seen.add(reconnectDelay(4));
	assert.ok(seen.size > 100, `expected a spread of delays, got ${seen.size} distinct`);
});

// The whole point of the backoff: the game servers restart daily for ~5 minutes, and
// the old fixed-5s loop spent that on ~60 dials and ~120 log lines.
test("a 5-minute outage costs ~10 dials, not ~60", () => {
	let elapsed = 0;
	let dials = 0;
	while (elapsed < 5 * 60 * 1000) {
		elapsed += reconnectDelay(dials, noJitter);
		dials++;
	}
	assert.ok(dials <= 12, `expected <=12 dials in a 5m outage, got ${dials}`);
	assert.ok(dials >= 6, `expected >=6 dials in a 5m outage, got ${dials}`);
});

// A reconnect must never be delayed by more than the ceiling, however long the outage:
// the bot has to come back promptly once the server does.
test("recovery latency is bounded by the ceiling", () => {
	assert.strictEqual(reconnectDelay(1000, noJitter), MAX_MS);
	// Even at the top of the jitter band, a bot comes back inside ~78s.
	assert.ok(reconnectDelay(1000, () => 1) <= MAX_MS * (1 + JITTER));
});

test("formatDuration reads at a glance", () => {
	assert.strictEqual(formatDuration(0), "0s");
	assert.strictEqual(formatDuration(45_000), "45s");
	assert.strictEqual(formatDuration(294_000), "4m54s");
	assert.strictEqual(formatDuration(3_720_000), "1h02m");
	assert.strictEqual(formatDuration(-5), "0s");
});
