const test = require("node:test");
const assert = require("node:assert");
const { CallerQuota, IDLE_EVICT_MS } = require("./callerQuota.js");

// The limiter is one bucket for the whole stack and its interactive queue
// drains before the background one. That is fairness between request KINDS and
// blindness between TENANTS: one bot issuing player lookups with ever-new ids
// empties the budget, and every other bot's roster poll then queues until it
// times out. Tracking dies platform-wide, silently, and nothing says whose
// traffic did it.

function clock(start = 0) {
	const c = { t: start, now: () => c.t };
	return c;
}

test("a caller gets its burst and is then refused", () => {
	const c = clock();
	const q = new CallerQuota({ ratePerMin: 3, burst: 3, now: c.now });

	assert.equal(q.take("bot-a"), true);
	assert.equal(q.take("bot-a"), true);
	assert.equal(q.take("bot-a"), true);
	assert.equal(q.take("bot-a"), false);
});

test("one flooding caller does not touch another's budget", () => {
	const c = clock();
	const q = new CallerQuota({ ratePerMin: 3, burst: 3, now: c.now });

	for (let i = 0; i < 100; i++) q.take("bot-a");

	assert.equal(q.take("bot-b"), true, "the quiet bot's roster poll must still go through");
});

test("callers that do not identify themselves share one bucket", () => {
	const c = clock();
	const q = new CallerQuota({ ratePerMin: 2, burst: 2, now: c.now });

	assert.equal(q.take(""), true);
	assert.equal(q.take(null), true);
	assert.equal(q.take(undefined), false, "an unidentified caller is not an unmetered one");
});

test("the budget refills", () => {
	const c = clock();
	const q = new CallerQuota({ ratePerMin: 60, burst: 2, now: c.now });
	q.take("bot-a");
	q.take("bot-a");
	assert.equal(q.take("bot-a"), false);

	c.t += 1000;

	assert.equal(q.take("bot-a"), true);
});

test("idle callers are forgotten so the map cannot grow forever", () => {
	const c = clock();
	const q = new CallerQuota({ ratePerMin: 5, burst: 5, now: c.now });
	q.take("gone");
	q.take("here");

	c.t += IDLE_EVICT_MS + 1;
	q.take("here");
	q.sweep();

	assert.equal(q.buckets.has("gone"), false);
	assert.equal(q.buckets.has("here"), true);
});

test("refusals are counted, so a flood is visible in /stats", () => {
	const c = clock();
	const q = new CallerQuota({ ratePerMin: 1, burst: 1, now: c.now });
	q.take("bot-a");

	q.take("bot-a");
	q.take("bot-a");

	assert.equal(q.snapshot().refused, 2);
	assert.equal(q.snapshot().callers, 1);
});

test("a caller id cannot be used to grow the map key by key", () => {
	const c = clock();
	const q = new CallerQuota({ ratePerMin: 5, burst: 5, now: c.now });

	q.take("x".repeat(5000));

	for (const key of q.buckets.keys()) assert.ok(key.length <= 64);
});
