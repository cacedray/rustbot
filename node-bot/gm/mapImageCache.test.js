const { test } = require("node:test");
const assert = require("node:assert/strict");
const { MapImageCache } = require("./mapImageCache.js");

const img = (bytes) => Buffer.alloc(bytes, 1);

test("a stored image comes back; an unknown key does not", () => {
	const cache = new MapImageCache({ maxBytes: 1000 });
	cache.set("a", img(10));
	assert.equal(cache.get("a").length, 10);
	assert.equal(cache.get("b"), null);
	assert.equal(cache.get(null), null, "no fingerprint = never a hit");
});

test("the byte budget evicts least-recently-USED, not least-recently-added", () => {
	const cache = new MapImageCache({ maxBytes: 25 });
	cache.set("a", img(10));
	cache.set("b", img(10));
	cache.get("a"); // 'a' is now the fresher of the two
	cache.set("c", img(10)); // over budget -> one must go

	assert.equal(cache.get("b"), null, "the untouched entry was evicted");
	assert.ok(cache.get("a"), "the recently read one survived");
	assert.ok(cache.get("c"));
	assert.ok(cache.bytes <= 25, "the accounting stays inside the budget");
});

test("bytes are accounted on overwrite, not double-counted", () => {
	const cache = new MapImageCache({ maxBytes: 1000 });
	cache.set("a", img(10));
	cache.set("a", img(30)); // same server, image replaced
	assert.equal(cache.bytes, 30);
	assert.equal(cache.entries.size, 1);
});

test("an entry past its TTL is a miss and is dropped", () => {
	const cache = new MapImageCache({ maxBytes: 1000, ttlMs: 1 });
	cache.set("a", img(10));
	// Reach in rather than sleeping — the age check is the point, not the clock.
	cache.entries.get("a").at -= 10;
	assert.equal(cache.get("a"), null);
	assert.equal(cache.bytes, 0, "a expired entry releases its bytes");
});

test("an image larger than the whole budget is refused, not thrashed in", () => {
	const cache = new MapImageCache({ maxBytes: 50 });
	cache.set("a", img(10));
	cache.set("huge", img(500));
	assert.equal(cache.get("huge"), null);
	assert.ok(cache.get("a"), "and it did not evict everything on the way out");
});

test("empty buffers are not cached (a failed fetch must stay a miss)", () => {
	const cache = new MapImageCache({ maxBytes: 1000 });
	cache.set("a", Buffer.alloc(0));
	cache.set("b", null);
	assert.equal(cache.entries.size, 0);
});
