const test = require("node:test");
const assert = require("node:assert");
const { TokenBucket } = require("./tokenBucket.js");

function clock(start = 0) {
	const c = { t: start, now: () => c.t };
	return c;
}

test("a full bucket spends its burst and then refuses", () => {
	const c = clock();
	const bucket = new TokenBucket({ capacity: 3, refillPerMinute: 60, now: c.now });

	assert.equal(bucket.take(), true);
	assert.equal(bucket.take(), true);
	assert.equal(bucket.take(), true);
	assert.equal(bucket.take(), false);
});

test("refusing does not spend, so the bucket recovers on schedule", () => {
	const c = clock();
	const bucket = new TokenBucket({ capacity: 2, refillPerMinute: 60, now: c.now });
	bucket.take();
	bucket.take();

	// Hammering it while empty must not push the debt deeper.
	for (let i = 0; i < 100; i++) assert.equal(bucket.take(), false);

	c.t += 1000; // 60/min == one token per second
	assert.equal(bucket.take(), true);
	assert.equal(bucket.take(), false);
});

test("refill stops at capacity", () => {
	const c = clock();
	const bucket = new TokenBucket({ capacity: 2, refillPerMinute: 60, now: c.now });
	bucket.take();
	bucket.take();

	c.t += 60 * 60 * 1000; // an hour idle
	assert.equal(bucket.take(), true);
	assert.equal(bucket.take(), true);
	assert.equal(bucket.take(), false);
});

test("a clock that jumps backwards neither mints tokens nor wedges the bucket", () => {
	const c = clock(10_000);
	const bucket = new TokenBucket({ capacity: 1, refillPerMinute: 60, now: c.now });
	assert.equal(bucket.take(), true);

	c.t = 5_000; // NTP correction
	assert.equal(bucket.take(), false);

	c.t = 6_500; // 1.5s of real time after the jump
	assert.equal(bucket.take(), true);
});

test("a fractional rate still adds up over time", () => {
	const c = clock();
	const bucket = new TokenBucket({ capacity: 1, refillPerMinute: 6, now: c.now });
	assert.equal(bucket.take(), true);

	c.t += 5_000; // half of the 10s it takes to earn one token
	assert.equal(bucket.take(), false);
	c.t += 5_000;
	assert.equal(bucket.take(), true);
});
