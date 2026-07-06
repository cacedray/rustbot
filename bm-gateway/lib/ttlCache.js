// TTL cache + in-flight dedup. This is the collapse point for duplicate work:
// N bots polling the same server's roster become 1 upstream call per TTL window
// (cache), and N *concurrent* misses for the same key share a single upstream
// promise (dedup) instead of racing N calls out.

class TtlCache {
	constructor({ now = Date.now, maxEntries = 500 } = {}) {
		this.now = now;
		this.maxEntries = maxEntries;
		this.map = new Map(); // key -> { value, expires }
		this.hits = 0;
		this.misses = 0;
	}

	get(key) {
		const entry = this.map.get(key);
		if (!entry) return undefined;
		if (entry.expires <= this.now()) {
			this.map.delete(key);
			return undefined;
		}
		return entry.value;
	}

	set(key, value, ttlMs) {
		// Cheap size cap: drop the oldest insertions (Map preserves order). At
		// gateway volumes this exists only to bound memory against key explosions.
		while (this.map.size >= this.maxEntries) {
			this.map.delete(this.map.keys().next().value);
		}
		this.map.set(key, { value, expires: this.now() + ttlMs });
	}

	get size() {
		return this.map.size;
	}
}

// Serve `key` from cache; on a miss run `fn` once even under concurrency and
// cache a successful result for ttlMs. Failures are never cached. Returns
// { value, source } with source: "cache" | "inflight" | "upstream" so the
// caller can count hits honestly (an inflight join didn't cost budget, but the
// initiating call did).
async function withCache(cache, inflight, key, ttlMs, fn) {
	const hit = cache.get(key);
	if (hit !== undefined) {
		cache.hits++;
		return { value: hit, source: "cache" };
	}
	const running = inflight.get(key);
	if (running) {
		cache.hits++;
		return { value: await running, source: "inflight" };
	}
	cache.misses++;
	const promise = fn();
	inflight.set(key, promise);
	try {
		const value = await promise;
		cache.set(key, value, ttlMs);
		return { value, source: "upstream" };
	} finally {
		inflight.delete(key);
	}
}

module.exports = { TtlCache, withCache };
