const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	encodeHeartbeatAck,
	nextStreamCount,
	loadAckType,
	installHeartbeatAck,
	describeDisconnectFrom,
	formatUptime,
} = require("./mcsHeartbeat.js");

// These assert the exact bytes on the wire. That is the point: protobufjs
// normalises mcs.proto's `last_stream_id_received` to `lastStreamIdReceived`,
// silently drops the snake_case spelling, and `verify()` returns ok either way —
// so an empty ack and a correct one are indistinguishable except by their bytes.

const AckType = loadAckType();

test("the ack encodes to the exact MCS wire bytes", () => {
	// [tag 0x01][len 0x02][field 2, varint -> 0x10][value 7]
	assert.equal(encodeHeartbeatAck(AckType, 7).toString("hex"), "01021007");
	assert.equal(encodeHeartbeatAck(AckType, 1).toString("hex"), "01021001");
});

test("a multi-byte stream id still encodes as a varint", () => {
	// 300 -> 0xac 0x02, so the payload grows and the length prefix tracks it.
	assert.equal(encodeHeartbeatAck(AckType, 300).toString("hex"), "010310ac02");
});

test("the ack is never silently empty", () => {
	// The regression this guards: `{ last_stream_id_received: 7 }` verifies fine
	// and encodes to "0100" — a valid but empty ack. If encodeHeartbeatAck ever
	// starts producing that for a real stream id, the fix has quietly stopped
	// answering the ping and the sockets go back to dying at ~27m34s.
	for (const id of [1, 2, 7, 42, 300, 65_535]) {
		assert.notEqual(
			encodeHeartbeatAck(AckType, id).toString("hex"),
			"0100",
			`stream id ${id} must not encode to an empty ack`,
		);
	}
});

test("the encoded ack round-trips back to the id we put in", () => {
	const buf = encodeHeartbeatAck(AckType, 9);
	assert.equal(buf[0], 1, "first byte is kHeartbeatAckTag");
	const decoded = AckType.decodeDelimited(buf.subarray(1));
	assert.equal(decoded.lastStreamIdReceived, 9);
});

test("stream count resets on LoginResponse and increments on everything else", () => {
	// The client object survives reconnects (only socket + parser are rebuilt),
	// so without the reset the counter would climb forever across connections and
	// report a stream id the server never sent.
	let n;
	n = nextStreamCount(undefined, 3); // LoginResponse starts a stream
	assert.equal(n, 1);
	n = nextStreamCount(n, 7); // IqStanza
	assert.equal(n, 2);
	n = nextStreamCount(n, 8); // DataMessageStanza
	assert.equal(n, 3);
	n = nextStreamCount(n, 0); // the HeartbeatPing counts as received too
	assert.equal(n, 4);
	n = nextStreamCount(n, 3); // reconnect -> new stream, back to 1
	assert.equal(n, 1);
});

test("the counter tolerates a missing starting value", () => {
	assert.equal(nextStreamCount(undefined, 8), 1);
	assert.equal(nextStreamCount(null, 8), 1);
	assert.equal(nextStreamCount(0, 8), 1);
});

test("FCM_MCS_ACK=0 leaves the prototype untouched", () => {
	const prev = process.env.FCM_MCS_ACK;
	process.env.FCM_MCS_ACK = "0";
	try {
		const fake = function () {};
		fake.prototype._onMessage = function () {};
		const before = fake.prototype._onMessage;
		assert.equal(installHeartbeatAck(fake), false);
		assert.equal(fake.prototype._onMessage, before);
	} finally {
		if (prev === undefined) delete process.env.FCM_MCS_ACK;
		else process.env.FCM_MCS_ACK = prev;
	}
});

// --- the reason every disconnect line now carries ---

test("uptime formats across the scales a listener actually lives", () => {
	assert.equal(formatUptime(1100), "1s");
	assert.equal(formatUptime(92_000), "1m32s");
	assert.equal(formatUptime(1_654_000), "27m34s", "the old pre-fix ceiling");
	assert.equal(formatUptime(3_744_000), "1h02m");
	assert.equal(formatUptime(NaN), "unknown uptime");
	assert.equal(formatUptime(-5), "unknown uptime");
});

test("a deliberate server Close is named as Google's doing, not ours", () => {
	const r = describeDisconnectFrom(
		{ sawClose: true, acks: 0, lastPingAt: null },
		1000,
	);
	assert.match(r, /Close stanza/);
	assert.match(r, /deliberately/);
});

test("a StreamError outranks everything else in the explanation", () => {
	const r = describeDisconnectFrom(
		{ sawStreamError: true, sawClose: true, lastPingAt: 500, acks: 1 },
		1000,
	);
	assert.match(r, /StreamError/);
});

test("a drop after we acked says so, and how long after", () => {
	const r = describeDisconnectFrom(
		{ acks: 2, lastPingAt: 10_000, sawClose: false },
		25_000,
	);
	assert.match(r, /15s after we acked/);
	assert.match(r, /2 ack\(s\)/);
});

test("an UNANSWERED ping is called out - this is the fix regressing", () => {
	// The one line that must never be quiet. If the ack breaks, sockets go back
	// to dying at ~27m34s and this is the only thing that would say why.
	const r = describeDisconnectFrom(
		{ acks: 0, lastPingAt: 10_000, sawClose: false },
		25_000,
	);
	assert.match(r, /UNANSWERED/);
	assert.match(r, /the ack is not working/);
});

test("a plain socket drop admits it has no explanation", () => {
	const r = describeDisconnectFrom({ acks: 0, lastPingAt: null }, 1000);
	assert.match(r, /no Close stanza and no heartbeat first/);
});

test("a missing state object does not throw", () => {
	assert.equal(typeof describeDisconnectFrom(undefined, 1000), "string");
	assert.equal(typeof describeDisconnectFrom(null, 1000), "string");
});

test("a library that no longer has _onMessage disables the ack instead of throwing", () => {
	const prev = process.env.FCM_MCS_ACK;
	delete process.env.FCM_MCS_ACK;
	try {
		assert.equal(installHeartbeatAck(function () {}), false, "no prototype method");
		assert.equal(installHeartbeatAck(null), false, "no class at all");
	} finally {
		if (prev !== undefined) process.env.FCM_MCS_ACK = prev;
	}
});
