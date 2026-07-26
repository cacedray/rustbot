const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const consoleBuffer = require("./consoleBuffer.js");

// install() hooks the REAL console — these tests write through it, which is
// fine: node:test captures test output per case, and the hook forwards to the
// original methods untouched.
consoleBuffer.install();

beforeEach(() => consoleBuffer._reset());

test("records through the console hook with level and formatting", () => {
	console.log("hello %s", "world");
	console.warn("careful");
	console.error("boom");

	const snap = consoleBuffer.snapshot(10);
	assert.equal(snap.available, true);
	assert.equal(snap.lines.length, 3);
	assert.deepEqual(
		snap.lines.map((l) => [l.level, l.text]),
		[
			["info", "hello world"],
			["warn", "careful"],
			["error", "boom"],
		],
	);
	assert.deepEqual(snap.counts, { error: 1, warn: 1 });
});

test("ring buffer drops the oldest past capacity, counts keep the truth", () => {
	for (let i = 0; i < consoleBuffer.CAPACITY + 50; i++) console.error(`line ${i}`);

	const snap = consoleBuffer.snapshot(consoleBuffer.CAPACITY);
	assert.equal(snap.lines.length, consoleBuffer.CAPACITY);
	// Oldest 50 fell out of the ring...
	assert.equal(snap.lines[0].text, "line 50");
	// ...but the cumulative error count still reports every one of them.
	assert.equal(snap.counts.error, consoleBuffer.CAPACITY + 50);
});

test("snapshot clamps the requested line count", () => {
	for (let i = 0; i < 20; i++) console.log(`l${i}`);
	assert.equal(consoleBuffer.snapshot(5).lines.length, 5);
	assert.equal(consoleBuffer.snapshot("nonsense").lines.length, 20); // default window ≥ what we have
	assert.equal(consoleBuffer.snapshot(-3).lines.length, 1);
});

test("oversized lines are truncated, not dropped", () => {
	console.log("x".repeat(10000));
	const [line] = consoleBuffer.snapshot(1).lines;
	assert.ok(line.text.length < 4100);
	assert.ok(line.text.endsWith("…[truncated]"));
});
