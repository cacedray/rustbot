const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	ApiLedger,
	classifyAppRequest,
	costOf,
	PLAYER_BUCKET_CAP,
} = require("./apiLedger.js");

// Deterministic clock the tests advance by hand.
function clock(start = 1_000_000) {
	let t = start;
	const now = () => t;
	now.advance = (ms) => (t += ms);
	return now;
}

test("classifyAppRequest: the request-type key wins over meta keys", () => {
	assert.equal(classifyAppRequest({ getInfo: {} }), "getInfo");
	assert.equal(classifyAppRequest({ entityId: 123, getEntityInfo: {} }), "getEntityInfo");
	assert.equal(classifyAppRequest({ entityId: 123, setEntityValue: { value: true } }), "setEntityValue");
	assert.equal(classifyAppRequest({ sendTeamMessage: { message: "hi" } }), "sendTeamMessage");
});

test("classifyAppRequest: garbage never throws — it lands in 'unknown'", () => {
	assert.equal(classifyAppRequest(null), "unknown");
	assert.equal(classifyAppRequest(undefined), "unknown");
	assert.equal(classifyAppRequest("getInfo"), "unknown");
	assert.equal(classifyAppRequest({}), "unknown");
	assert.equal(classifyAppRequest({ entityId: 5 }), "unknown");
});

test("cost table: sendTeamMessage 2, getMap 5, camera 0.01, default 1", () => {
	assert.equal(costOf("sendTeamMessage"), 2);
	assert.equal(costOf("getMap"), 5);
	assert.equal(costOf("cameraInput"), 0.01);
	assert.equal(costOf("getTeamInfo"), 1);
	assert.equal(costOf("someFutureRequest"), 1);
});

test("record() counts calls and tokens per type", () => {
	const led = new ApiLedger({ now: clock() });
	led.record("getTeamInfo");
	led.record("getTeamInfo");
	led.record("sendTeamMessage");
	const s = led.snapshot();
	assert.equal(s.totalCalls, 3);
	assert.equal(s.totalTokens, 4); // 1 + 1 + 2
	assert.deepEqual(s.byType.getTeamInfo, { calls: 2, tokens: 2 });
	assert.deepEqual(s.byType.sendTeamMessage, { calls: 1, tokens: 2 });
});

test("lastMin/lastHour windows slide; totals never shrink", () => {
	const now = clock();
	const led = new ApiLedger({ now });
	led.record("getInfo");
	now.advance(30 * 1000);
	led.record("getInfo");
	let s = led.snapshot();
	assert.equal(s.lastMinCalls, 2);

	now.advance(45 * 1000); // first call is now 75s old
	s = led.snapshot();
	assert.equal(s.lastMinCalls, 1);
	assert.equal(s.lastHourCalls, 2);

	now.advance(2 * 60 * 60 * 1000); // both beyond the hour ring
	s = led.snapshot();
	assert.equal(s.lastMinCalls, 0);
	assert.equal(s.lastHourCalls, 0);
	assert.equal(s.totalCalls, 2, "running totals survive the ring pruning");
});

test("bucket estimate: drains by cost, refills 3/s, caps at 25", () => {
	const now = clock();
	const led = new ApiLedger({ now });

	// Burn 10 tokens instantly: 5x sendTeamMessage.
	for (let i = 0; i < 5; i++) led.record("sendTeamMessage");
	assert.equal(led.snapshot().bucket.tokens, 15);

	// 2s later: +6 refill.
	now.advance(2000);
	assert.equal(led.snapshot().bucket.tokens, 21);

	// A long quiet spell refills to the cap, never beyond.
	now.advance(60 * 1000);
	assert.equal(led.snapshot().bucket.tokens, PLAYER_BUCKET_CAP);
});

test("bucket estimate clamps at 0 under a burst instead of going negative", () => {
	const led = new ApiLedger({ now: clock() });
	for (let i = 0; i < 30; i++) led.record("sendTeamMessage"); // 60 tokens in one instant
	assert.equal(led.snapshot().bucket.tokens, 0);
});

test("record() returns the post-charge bucket for low-water warnings", () => {
	const now = clock();
	const led = new ApiLedger({ now });
	let last = PLAYER_BUCKET_CAP;
	for (let i = 0; i < 12; i++) last = led.record("sendTeamMessage");
	assert.ok(last < 5, `12 instant chat sends must drain below the warn floor (got ${last})`);
});

test("reconnect gap: the away time credits the bucket by itself (no reset call)", () => {
	const now = clock();
	const led = new ApiLedger({ now });
	for (let i = 0; i < 10; i++) led.record("sendTeamMessage"); // down to 5
	now.advance(10 * 1000); // e.g. a disconnect + backoff dial later
	// 5 + 30 refill, capped at 25 — same as the server's own bucket while we were away.
	assert.equal(led.snapshot().bucket.tokens, PLAYER_BUCKET_CAP);
});

test("idle delegate math: 2 polls/s for a minute reads ~120 tokens/min", () => {
	const now = clock();
	const led = new ApiLedger({ now });
	for (let i = 0; i < 60; i++) {
		led.record("getTeamInfo");
		led.record("getMapMarkers");
		now.advance(1000);
	}
	const s = led.snapshot();
	assert.equal(s.lastMinTokens, 120);
	// Refill (3/s) outpaces the 2/s drain: the bucket stays pinned at the cap.
	assert.equal(s.bucket.tokens, PLAYER_BUCKET_CAP);
});
