const test = require("node:test");
const assert = require("node:assert");
const { TtlCache, withCache } = require("./ttlCache.js");

function fakeClock(start = 0) {
	let t = start;
	const now = () => t;
	now.advance = (ms) => (t += ms);
	return now;
}

test("get returns value until TTL expires", () => {
	const now = fakeClock();
	const cache = new TtlCache({ now });
	cache.set("k", "v", 1000);
	assert.equal(cache.get("k"), "v");
	now.advance(999);
	assert.equal(cache.get("k"), "v");
	now.advance(1);
	assert.equal(cache.get("k"), undefined);
});

test("size cap evicts oldest entries", () => {
	const now = fakeClock();
	const cache = new TtlCache({ now, maxEntries: 2 });
	cache.set("a", 1, 1000);
	cache.set("b", 2, 1000);
	cache.set("c", 3, 1000);
	assert.equal(cache.get("a"), undefined);
	assert.equal(cache.get("b"), 2);
	assert.equal(cache.get("c"), 3);
});

test("withCache: concurrent misses share ONE upstream call", async () => {
	const now = fakeClock();
	const cache = new TtlCache({ now });
	const inflight = new Map();
	let calls = 0;
	let release;
	const fn = () =>
		new Promise((resolve) => {
			calls++;
			release = () => resolve("result");
		});

	const p1 = withCache(cache, inflight, "k", 1000, fn);
	const p2 = withCache(cache, inflight, "k", 1000, fn);
	release();
	const [r1, r2] = await Promise.all([p1, p2]);

	assert.equal(calls, 1);
	assert.equal(r1.value, "result");
	assert.equal(r2.value, "result");
	assert.equal(r1.source, "upstream");
	assert.equal(r2.source, "inflight");
	// Initiator counts as the miss, the joiner as a hit.
	assert.equal(cache.misses, 1);
	assert.equal(cache.hits, 1);
});

test("withCache: subsequent call inside TTL is a cache hit, after TTL goes upstream", async () => {
	const now = fakeClock();
	const cache = new TtlCache({ now });
	const inflight = new Map();
	let calls = 0;
	const fn = async () => ++calls;

	assert.equal((await withCache(cache, inflight, "k", 1000, fn)).source, "upstream");
	assert.equal((await withCache(cache, inflight, "k", 1000, fn)).source, "cache");
	now.advance(1001);
	const third = await withCache(cache, inflight, "k", 1000, fn);
	assert.equal(third.source, "upstream");
	assert.equal(calls, 2);
});

test("withCache: failures are not cached and inflight is cleaned up", async () => {
	const now = fakeClock();
	const cache = new TtlCache({ now });
	const inflight = new Map();
	let calls = 0;
	const failing = async () => {
		calls++;
		throw new Error("boom");
	};

	await assert.rejects(withCache(cache, inflight, "k", 1000, failing), /boom/);
	assert.equal(inflight.size, 0);
	await assert.rejects(withCache(cache, inflight, "k", 1000, failing), /boom/);
	assert.equal(calls, 2); // second attempt really went upstream again
});
