// Bounded, server-side cache for the live dashboard's map JPEG.
//
// WHY. A cold map fetch is a real Rust+ `getMap` — 5 tokens out of the GAME
// SERVER's per-IP bucket, which is the scarcest resource on the platform and is
// shared by every bot on that server across all users. Browsers revalidate with
// If-None-Match against the wipe fingerprint and cost nothing, but a client that
// simply omits that header in a loop turned one logged-in session into sustained
// throttling for every bot on that server (readiness audit, 2026-07-27).
//
// WHY NOT JUST RETAIN IT ON THE FEED AGAIN. That is what an earlier fix
// removed, and for a good reason: one ~1 MB image per game server, held forever,
// was ~1 GB of idle heap at 1,000 servers — paid for every server that exists,
// whether or not anyone ever looks at it. So this cache is bounded on BOTH axes:
//   * total bytes, with LRU eviction, and
//   * age, so a map nobody has asked for in a while is dropped.
// Only ON-DEMAND fetches populate it (never the feed's own geometry getMap), so
// what stays resident is proportional to the servers being WATCHED right now,
// not to the number of servers that exist.
//
// The key is the wipe fingerprint (`seed:mapSize:wipeTime` — the same string the
// ETag carries), so a wipe changes the key and the stale image simply ages out:
// there is no invalidation step that can be forgotten.

const DEFAULT_MAX_BYTES = 32 * 1024 * 1024; // ~32 maps resident
const DEFAULT_TTL_MS = 30 * 60 * 1000;

class MapImageCache {
	constructor(opts = {}) {
		this.maxBytes = opts.maxBytes || DEFAULT_MAX_BYTES;
		this.ttlMs = opts.ttlMs || DEFAULT_TTL_MS;
		// Map preserves insertion order, which is what makes it an LRU: a hit
		// re-inserts at the end, eviction takes from the front.
		this.entries = new Map();
		this.bytes = 0;
		this.hits = 0;
		this.misses = 0;
	}

	/** The cached image for this key, or null. A hit is also a "recently used" mark. */
	get(key) {
		if (!key) return null;
		const entry = this.entries.get(key);
		if (!entry) {
			this.misses++;
			return null;
		}
		if (Date.now() - entry.at > this.ttlMs) {
			this.#drop(key, entry);
			this.misses++;
			return null;
		}
		// Re-insert at the end (most recently used).
		this.entries.delete(key);
		this.entries.set(key, entry);
		this.hits++;
		return entry.buf;
	}

	set(key, buf) {
		if (!key || !buf || !buf.length) return;
		// A single image larger than the whole budget would evict everything and
		// then itself — refuse it instead of thrashing.
		if (buf.length > this.maxBytes) return;
		const existing = this.entries.get(key);
		if (existing) this.#drop(key, existing);
		this.entries.set(key, { buf, at: Date.now() });
		this.bytes += buf.length;
		this.#evictToBudget();
	}

	#drop(key, entry) {
		this.entries.delete(key);
		this.bytes -= entry.buf.length;
	}

	#evictToBudget() {
		while (this.bytes > this.maxBytes && this.entries.size > 0) {
			const oldestKey = this.entries.keys().next().value;
			this.#drop(oldestKey, this.entries.get(oldestKey));
		}
	}

	/** For /healthz + tests. */
	stats() {
		return {
			entries: this.entries.size,
			bytes: this.bytes,
			maxBytes: this.maxBytes,
			hits: this.hits,
			misses: this.misses,
		};
	}

	clear() {
		this.entries.clear();
		this.bytes = 0;
	}
}

// One cache for the process — it is shared across game servers on purpose, so
// the byte budget is a whole-process ceiling rather than a per-server one that
// multiplies by however many servers happen to exist.
const megabytes = Number(process.env.MAP_IMAGE_CACHE_MB);
const mapImageCache = new MapImageCache({
	maxBytes: Number.isFinite(megabytes) && megabytes > 0
		? megabytes * 1024 * 1024
		: DEFAULT_MAX_BYTES,
});

module.exports = { MapImageCache, mapImageCache, DEFAULT_MAX_BYTES, DEFAULT_TTL_MS };
