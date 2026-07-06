const test = require("node:test");
const assert = require("node:assert");
const { Limiter } = require("./limiter.js");

function fakeClock(start = 0) {
	let t = start;
	const now = () => t;
	now.advance = (ms) => (t += ms);
	return now;
}

test("burst grants immediately, then queues", async () => {
	const now = fakeClock();
	const limiter = new Limiter({ ratePerMin: 60, burst: 2, now });
	await limiter.acquire("interactive");
	await limiter.acquire("interactive");
	let granted = false;
	const third = limiter.acquire("interactive").then(() => (granted = true));
	await Promise.resolve();
	assert.equal(granted, false);

	now.advance(1000); // 60/min => 1 token/sec
	limiter.pump();
	await third;
	assert.equal(granted, true);
});

test("refill never exceeds burst", async () => {
	const now = fakeClock();
	const limiter = new Limiter({ ratePerMin: 60, burst: 3, now });
	now.advance(60 * 60 * 1000);
	limiter._refill();
	assert.equal(limiter.tokens, 3);
});

test("interactive waiters drain before background", async () => {
	const now = fakeClock();
	const limiter = new Limiter({ ratePerMin: 60, burst: 1, now });
	await limiter.acquire("background"); // burn the burst

	const order = [];
	const bg = limiter.acquire("background").then(() => order.push("background"));
	const fg = limiter.acquire("interactive").then(() => order.push("interactive"));

	now.advance(1000);
	limiter.pump(); // one token — must go to interactive
	now.advance(1000);
	limiter.pump();
	await Promise.all([bg, fg]);
	assert.deepEqual(order, ["interactive", "background"]);
});

test("queued waiter times out with queue-timeout", async () => {
	const now = fakeClock();
	const limiter = new Limiter({ ratePerMin: 60, burst: 1, queueTimeoutMs: 5000, now });
	await limiter.acquire("background");
	const waiting = limiter.acquire("background");
	now.advance(6000);
	// refill would grant a token, but the deadline passed first — pump checks
	// deadlines before granting.
	limiter.tokens = 0;
	limiter.lastRefill = now();
	limiter.pump();
	await assert.rejects(waiting, (err) => err.code === "queue-timeout");
});

test("queue cap rejects with queue-full", async () => {
	const now = fakeClock();
	const limiter = new Limiter({ ratePerMin: 60, burst: 1, maxQueued: 1, now });
	await limiter.acquire("background");
	const q1 = limiter.acquire("background");
	await assert.rejects(limiter.acquire("background"), (err) => err.code === "queue-full");
	now.advance(1000);
	limiter.pump();
	await q1;
});

test("token available but queue non-empty: new acquire cannot jump the line", async () => {
	const now = fakeClock();
	const limiter = new Limiter({ ratePerMin: 60, burst: 1, now });
	await limiter.acquire("interactive");
	const first = limiter.acquire("interactive");
	now.advance(1000); // a token exists now, but `first` is queued
	let jumped = false;
	const second = limiter.acquire("interactive").then(() => (jumped = true));
	await Promise.resolve();
	assert.equal(jumped, false);
	limiter.pump(); // grants to `first`
	await first;
	now.advance(1000);
	limiter.pump();
	await second;
});
