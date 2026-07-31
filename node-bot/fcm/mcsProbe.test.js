const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	formatCensus,
	formatDuration,
	verdictFor,
	tagName,
	pick,
	installMcsProbe,
} = require("./mcsProbe.js");

// The probe's whole job is to make one overnight run conclusive, so the line it
// prints on disconnect has to distinguish the three explanations by itself:
// unacked heartbeat timeout, deliberate server close (eviction), and "Google just
// caps connection lifetime". These cover each shape.

test("tagName knows the MCS wire tags and degrades on unknown ones", () => {
	assert.equal(tagName(0), "HeartbeatPing");
	assert.equal(tagName(1), "HeartbeatAck");
	assert.equal(tagName(3), "LoginResponse");
	assert.equal(tagName(4), "Close");
	assert.equal(tagName(8), "DataMessageStanza");
	assert.equal(tagName(10), "StreamErrorStanza");
	assert.equal(tagName(99), "tag99", "an unmapped tag still names itself");
});

test("pick reads snake_case and camelCase, because protobufjs may hand us either", () => {
	assert.equal(pick({ interval_ms: 5 }, "interval_ms", "intervalMs"), 5);
	assert.equal(pick({ intervalMs: 5 }, "interval_ms", "intervalMs"), 5);
	assert.equal(pick(undefined, "interval_ms"), undefined);
	assert.equal(pick({ a: null }, "a"), undefined, "null is not a value");
	assert.equal(pick({ a: 0 }, "a"), 0, "but zero is");
});

test("formatDuration renders the scales the log actually shows", () => {
	assert.equal(formatDuration(1100), "1s");
	assert.equal(formatDuration(59_000), "59s");
	assert.equal(formatDuration(1_680_000), "28m00s", "the 28 min cycle");
	assert.equal(formatDuration(92_000), "1m32s");
	assert.equal(formatDuration(-1), "unknown");
	assert.equal(formatDuration(NaN), "unknown");
});

test("formatCensus orders by tag and hides zero counts", () => {
	assert.equal(
		formatCensus({ 3: 1, 0: 2, 8: 5 }),
		"HeartbeatPing=2 LoginResponse=1 DataMessageStanza=5",
		"ascending by tag regardless of insertion order",
	);
	assert.equal(formatCensus({ 0: 0, 3: 1 }), "LoginResponse=1");
	assert.equal(formatCensus({}), "none");
	assert.equal(formatCensus(null), "none");
});

test("verdict: heartbeat pings arrived and went unacked -> acking is the fix", () => {
	const v = verdictFor({
		startedAt: 0,
		endedAt: 1_680_000,
		counts: { 0: 2, 3: 1 },
		heartbeatIntervalMs: 1_680_000,
	});
	assert.match(v, /2 heartbeat ping\(s\) arrived and were NOT acked/);
	assert.match(v, /lived 1\.00x the advertised heartbeat interval/);
});

test("verdict: no ping ever arrived -> an ack would have changed nothing", () => {
	const v = verdictFor({
		startedAt: 0,
		endedAt: 1_680_000,
		counts: { 3: 1, 8: 4 },
		heartbeatIntervalMs: null,
	});
	assert.match(v, /NO heartbeat ping ever arrived/);
	assert.doesNotMatch(v, /lived .*x the advertised/, "no interval, no ratio");
});

test("verdict: a Close stanza on a short life reads as eviction, not timeout", () => {
	// The shape to expect if dev and prod hold the same androidId: Google drops
	// one of the two logins, and it will NOT look like a heartbeat timeout.
	const v = verdictFor({
		startedAt: 0,
		endedAt: 20_000,
		counts: { 3: 1, 4: 1 },
		heartbeatIntervalMs: 1_680_000,
	});
	assert.match(v, /NO heartbeat ping ever arrived/);
	assert.match(v, /server sent Close x1/);
	assert.match(v, /lived 0\.01x the advertised heartbeat interval/);
});

test("verdict surfaces a StreamError when the server explains itself", () => {
	const v = verdictFor({
		startedAt: 0,
		endedAt: 5_000,
		counts: { 10: 1 },
		heartbeatIntervalMs: null,
	});
	assert.match(v, /server sent StreamError x1/);
});

test("installMcsProbe stays inert without the env flag", () => {
	const prev = process.env.FCM_MCS_PROBE;
	delete process.env.FCM_MCS_PROBE;
	try {
		const fake = function () {};
		fake.prototype._onMessage = function () {};
		const before = fake.prototype._onMessage;
		assert.equal(installMcsProbe(fake), false, "not installed when unset");
		assert.equal(fake.prototype._onMessage, before, "prototype untouched");
	} finally {
		if (prev === undefined) delete process.env.FCM_MCS_PROBE;
		else process.env.FCM_MCS_PROBE = prev;
	}
});
