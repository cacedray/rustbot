// RustMaps content-CDN overlays for the live dashboard map (node-spawn heatmap
// and siblings). Verified 2026-07-30 against Rustafied EU Long - Large.
//
// PIPELINE. The overlay PNGs live on content.rustmaps.com, an OPEN (no-auth)
// CDN that IS reachable directly (unlike api.battlemetrics.com, which the
// residential IP is Cloudflare-banned from). What is NOT computable is the
// map's rustmaps id — a content hash we can only read back from BattleMetrics'
// server detail (`attributes.details.rust_maps`), which DOES go through the
// bm-gateway/relay like every other BM call. So resolution is ONE BM call per
// wipe; the image is a direct CDN GET per wipe. Both are cached by the rustmaps
// mapid, which changes on wipe, so nothing is fetched twice within a wipe.
//
// TRANSFORM (the web overlay math mirrors this): RustMaps renders at 1px per
// world unit with a fixed 500-world ocean border on EACH side, so image px =
// worldSize + 1000 (measured across 4000 / 4500 / 4750 maps). The playable
// square [0, size] therefore sits at rustmaps-px [500, size+500]. The overlay
// PNGs are transparent (alpha dots), so they composite over the base map.

// ⚠️ SHELVED 2026-08-04. NOTHING IN THIS PROCESS TALKS TO rustmaps.com ANY MORE.
//
// Both outbound paths below (the content CDN and the key-gated v4 API) are
// switched off at the top of getLayer() and getMonuments(), so the node-spawn
// heatmap and the water-well / god-rock markers are gone from the live map. The
// pipeline, the caches and the coordinate transform are all left intact: this is
// one constant away from working again.
//
// What is deliberately NOT shelved is resolveRef(). It reads the rustmaps mapid
// out of BattleMetrics' own server payload (`attributes.details.rust_maps`), so
// it is a BM call, not a RustMaps one, and it is what getMapUrl() needs to build
// the "open this map on RustMaps" link the dashboard now offers instead of
// re-drawing their data. Linking out is the whole point: one BM call per wipe,
// zero requests to rustmaps.com, and the user gets the full map on the site that
// actually owns it.
//
// Side effect worth knowing: RUSTMAPS_API_KEY is now unused. It is still read
// below so that un-shelving needs no config change, and it is still set in the
// dev and prod .env files.

const { MapImageCache } = require("./mapImageCache.js");
const { RustMapsDiskCache, defaultDir } = require("./rustmapsDiskCache.js");
const { parseMonuments } = require("./rustmapsMonuments.js");

// The single switch. Flip to false and the CDN + v4 fetches come back exactly
// as they were; the web half is in web/src/pages/ServerDashboard.tsx.
const RUSTMAPS_FETCH_SHELVED = true;

// Where a human goes to see everything we stopped drawing. The BM payload
// carries this as `rust_maps.url` and parseRustMapsRef already pulls the mapid
// out of it, so building it back is exact rather than a guess.
const SITE_MAP_BASE = "https://rustmaps.com/map";

const CDN_BASE = "https://content.rustmaps.com/maps";
// The v4 API, unlike the content CDN, is KEY-GATED (401 without one) and rate
// limited per minute. Everything about the caching below exists because of that:
// one call per map, ever, and never one per viewer.
const API_BASE = "https://api.rustmaps.com/v4/maps";

// The overlay files that actually exist on the CDN (probed 2026-07-30). Only
// these are fetchable — anything else 404s, and the allowlist stops a caller
// from turning ?layer= into an open proxy to arbitrary CDN paths.
const LAYER_FILES = Object.freeze({
	nodes: "nodes.png", // ore node spawns — the headline heatmap
	hemp: "hemp.png",
	berries: "berries.png",
});

function isKnownLayer(layer) {
	return Object.prototype.hasOwnProperty.call(LAYER_FILES, layer);
}

// Does this rust_maps block describe the world we are actually connected to?
// Fails CLOSED: a field we can't compare (missing on either side) counts as a
// mismatch, because serving the wrong map is worse than serving none.
function sameWorld(rm, expected) {
	if (expected.size != null && String(rm.size) !== String(expected.size)) return false;
	if (expected.seed != null && String(rm.seed) !== String(expected.seed)) return false;
	return true;
}

// Pull { mapid, saveVersion } out of a BM `GET /servers/{id}` body. Both live on
// `attributes.details.rust_maps`: thumbnailUrl embeds them as
// `/maps/<saveVersion>/<mapid>/thumbnail.webp`, and `url` carries the mapid as a
// fallback. Returns null on anything unexpected (a server BM can't map, a
// Cloudflare HTML page, a shape change) — never throws.
//
// `expected` ({ seed, size } from our own getInfo) is the correctness guard, and
// it is not optional paranoia: a busy host runs MANY Rust servers on ONE IP
// (Facepunch had a 4500 and a 3750 world on ours), and the tracker resolves the
// BM server by IP — so a mis-resolution hands us a DIFFERENT map's heatmap,
// which renders perfectly and is silently, completely wrong. Verified live
// 2026-07-30: the dashboard drew a 3750-world node layer over a 4500 map.
function parseRustMapsRef(body, expected) {
	const rm =
		body &&
		body.data &&
		body.data.attributes &&
		body.data.attributes.details &&
		body.data.attributes.details.rust_maps;
	if (!rm || typeof rm !== "object") return null;
	if (expected && !sameWorld(rm, expected)) return null;
	let mapid = null;
	let saveVersion = null;
	const thumb = String(rm.thumbnailUrl || "");
	const m = thumb.match(/\/maps\/(\d+)\/([0-9a-f]{16,})\//i);
	if (m) {
		saveVersion = m[1];
		mapid = m[2];
	}
	if (!mapid) {
		const u = String(rm.url || "").match(/\/map\/([0-9a-f]{16,})/i);
		if (u) mapid = u[1];
	}
	if (!mapid || !saveVersion) return null;
	return { mapid, saveVersion };
}

function layerUrl(mapid, saveVersion, layer) {
	if (!isKnownLayer(layer)) return null;
	return `${CDN_BASE}/${saveVersion}/${mapid}/${LAYER_FILES[layer]}`;
}

// Holds the fetched overlay PNGs (keyed by rustmaps mapid + layer, so a wipe's
// new mapid re-fetches and the old ones age out) and the resolved refs (keyed
// by wipe fingerprint). Orchestration is injected so both halves are stubbable:
// `fetchServerDetail` does the BM call (bm-gateway, the stack's single egress)
// and `fetchImage` does the CDN GET.
class RustMapsOverlays {
	constructor(opts = {}) {
		// Overlays are ~0.7-1 MB each; a handful of watched servers x a few
		// layers. The mapid key already guarantees a wipe re-fetches, so the TTL
		// here is purely a memory bound — when it expires the bytes come back
		// off disk, NOT off the CDN, so it must not be read as a refetch clock.
		this.images =
			opts.imageCache ||
			new MapImageCache({
				maxBytes: (Number(process.env.RUSTMAPS_CACHE_MB) || 64) * 1024 * 1024,
				ttlMs: 12 * 60 * 60 * 1000,
			});
		// Memory is the hot tier; DISK is the durable one. The CDN is only ever
		// touched when both miss, which — because both are keyed by the mapid,
		// and a wipe mints a new mapid — means once per map, not once per
		// process. `disk: null` opts out (tests).
		this.disk =
			opts.disk === null
				? null
				: opts.disk || new RustMapsDiskCache({ dir: defaultDir() });
		this.fetchImage = opts.fetchImage || defaultFetchImage;
		// Water wells + god rocks (rustmapsMonuments.js). Separate from the image
		// fetcher because it hits a different host with a different auth story.
		// No key configured = the feature is simply absent, never an error.
		this.apiKey = opts.apiKey ?? process.env.RUSTMAPS_API_KEY ?? null;
		// Whether this instance is still allowed to talk to rustmaps.com. OFF in
		// production (see the banner at the top of this file). Per instance rather
		// than a bare module constant so the CDN/API pipeline underneath stays
		// end-to-end testable while the real thing makes no request at all.
		this.fetchShelved = opts.fetchShelved ?? RUSTMAPS_FETCH_SHELVED;
		this.fetchMonumentsJson = opts.fetchMonumentsJson || defaultFetchMonumentsJson;
		this.monuments = new Map(); // mapid -> parsed list (hot tier)
		this.inflightMonuments = new Map(); // mapid -> Promise
		this.log = opts.log || null; // optional; "why is there no overlay" is worth a line
		// ?? not ||: 0 is a meaningful value ("retry immediately", used by tests).
		this.negativeMs = opts.negativeMs ?? 5 * 60 * 1000;
		this.refs = new Map(); // wipeVersion -> { mapid, saveVersion }
		this.inflightRef = new Map(); // wipeVersion -> Promise
		this.inflightImg = new Map(); // "mapid|layer" -> Promise
		this.negativeUntil = new Map(); // wipeVersion -> ts (retry-after a failed resolve)
	}

	// Resolve (and cache) the rustmaps ref for a wipe. `fetchServerDetail` is an
	// async () => BM body, called at most once per wipe (in-flight deduped); a
	// failed/unmapped resolve is negative-cached briefly so it doesn't hammer
	// the gateway. `expected` ({ seed, size }) is checked EVERY resolve — a ref
	// that describes another world is refused rather than cached, so a wrong
	// answer can never get locked in for the rest of the wipe.
	async resolveRef(wipeVersion, fetchServerDetail, expected) {
		if (!wipeVersion) return null;
		const cached = this.refs.get(wipeVersion);
		if (cached) return cached;
		// Disk before BattleMetrics: the wipeVersion already encodes seed, size
		// and wipe time, so a ref stored under it was validated against exactly
		// this world. Restoring it means a redeploy costs no BM call at all.
		const stored = this.disk && this.disk.getRef(wipeVersion);
		if (stored) {
			this.refs.set(wipeVersion, stored);
			return stored;
		}
		if (Date.now() < (this.negativeUntil.get(wipeVersion) || 0)) return null;
		if (this.inflightRef.has(wipeVersion)) return this.inflightRef.get(wipeVersion);
		const p = (async () => {
			let ref = null;
			try {
				ref = parseRustMapsRef(await fetchServerDetail(), expected);
			} catch {
				ref = null;
			}
			if (ref) {
				this.refs.set(wipeVersion, ref);
				if (this.disk) this.disk.putRef(wipeVersion, ref);
			} else {
				this.negativeUntil.set(wipeVersion, Date.now() + this.negativeMs);
				if (this.log) {
					this.log.warn(
						`no rustmaps map for ${wipeVersion} (BattleMetrics has no map, or its listing describes a different world) - overlay unavailable`,
					);
				}
			}
			this.inflightRef.delete(wipeVersion);
			return ref;
		})();
		this.inflightRef.set(wipeVersion, p);
		return p;
	}

	/**
	 * The rustmaps.com page for THIS server's current map, or null.
	 *
	 * The only RustMaps-shaped thing the dashboard still does, and it costs no
	 * request to rustmaps.com at all: the mapid comes out of BattleMetrics'
	 * server payload via resolveRef, which is cached in memory, then on disk
	 * (`refs.json`, keyed by wipeVersion), so a whole wipe costs one BM call and
	 * a redeploy costs none.
	 *
	 * Null is a normal answer, not an error: BM may have no listing for this
	 * server, or its listing may describe a different world on the same IP (the
	 * `expected` check in resolveRef). The dashboard simply hides the button.
	 */
	async getMapUrl(ctx) {
		const ref = await this.resolveRef(
			ctx.wipeVersion,
			ctx.fetchServerDetail,
			ctx.expected,
		);
		if (!ref || !ref.mapid) return null;
		return `${SITE_MAP_BASE}/${ref.mapid}`;
	}

	// The PNG bytes for a layer, or null. `ctx.wipeVersion` keys the ref cache;
	// `ctx.fetchServerDetail` is the BM call, used only on a ref miss;
	// `ctx.expected` is our own { seed, size } — the world the ref must describe.
	async getLayer(layer, ctx) {
		if (this.fetchShelved) return null; // no request leaves for the CDN
		if (!isKnownLayer(layer)) return null;
		const ref = await this.resolveRef(
			ctx.wipeVersion,
			ctx.fetchServerDetail,
			ctx.expected,
		);
		if (!ref) return null;
		const key = `${ref.mapid}|${layer}`;
		const hit = this.images.get(key);
		if (hit) return hit;
		if (this.inflightImg.has(key)) return this.inflightImg.get(key);
		if (Date.now() < (this.negativeUntil.get(key) || 0)) return null;
		const url = layerUrl(ref.mapid, ref.saveVersion, layer);
		const p = (async () => {
			// Disk before the CDN. This is what makes it one download per MAP
			// rather than one per process: after a redeploy the bytes are still
			// here, keyed by a mapid that only a wipe can change.
			if (this.disk) {
				const onDisk = await this.disk.get(ref.mapid, layer);
				if (onDisk) {
					this.images.set(key, onDisk);
					this.inflightImg.delete(key);
					return onDisk;
				}
			}
			let buf = null;
			let failure = null;
			try {
				buf = await this.fetchImage(url);
				if (!buf || !buf.length) failure = "CDN returned no image";
			} catch (err) {
				failure = (err && err.message) || String(err);
			}
			if (buf && buf.length) {
				this.images.set(key, buf);
				if (this.disk) await this.disk.set(ref.mapid, layer, buf);
			} else {
				// Back off. Without this a CDN failure was retried on EVERY dashboard
				// request — the 2s snapshot loop meant a down or slow CDN turned into
				// a hot outbound retry loop, silently, for as long as the page was open.
				this.negativeUntil.set(key, Date.now() + this.negativeMs);
				if (this.log) {
					this.log.warn(
						`rustmaps ${layer} fetch failed (${failure}) for map ${ref.mapid} - ` +
							`retrying in ${Math.round(this.negativeMs / 1000)}s`,
					);
				}
			}
			this.inflightImg.delete(key);
			return buf;
		})();
		this.inflightImg.set(key, p);
		return p;
	}

	// Water wells + god rocks for this wipe, in RUST+ world coordinates, or null.
	// Same three-tier shape as getLayer (memory -> disk -> upstream) and the same
	// ref, so it costs no extra BattleMetrics call. `ctx.expected.size` is our own
	// map size from getInfo and is both the centring offset and the correctness
	// guard (see rustmapsMonuments.parseMonuments).
	//
	// Resolves null when no API key is configured, when the ref will not resolve,
	// or when the API refuses us — all of which mean "no extra markers", never an
	// error the dashboard has to render.
	async getMonuments(ctx) {
		if (this.fetchShelved) return null; // no request leaves for the v4 API
		if (!this.apiKey) return null;
		const size = ctx && ctx.expected && ctx.expected.size;
		if (!size) return null;
		const ref = await this.resolveRef(
			ctx.wipeVersion,
			ctx.fetchServerDetail,
			ctx.expected,
		);
		if (!ref) return null;
		const key = ref.mapid;
		const hit = this.monuments.get(key);
		if (hit) return hit;
		if (this.inflightMonuments.has(key)) return this.inflightMonuments.get(key);
		if (Date.now() < (this.negativeUntil.get(`mon|${key}`) || 0)) return null;
		const p = (async () => {
			try {
				// Disk before the API. This is what makes it one call per MAP rather
				// than one per process, which matters far more here than for the CDN:
				// the key has a per-minute budget and a redeploy would otherwise spend
				// one call per watched server at once.
				if (this.disk) {
					const stored = this.disk.getJson(ref.mapid, "monuments");
					if (stored && Array.isArray(stored)) {
						this.monuments.set(key, stored);
						return stored;
					}
				}
				let parsed = null;
				let failure = null;
				try {
					const body = await this.fetchMonumentsJson(ref.mapid, this.apiKey);
					parsed = body ? parseMonuments(body, size) : null;
					if (!parsed || !parsed.length) failure = "no matching monuments in the response";
				} catch (err) {
					failure = (err && err.message) || String(err);
				}
				if (parsed && parsed.length) {
					this.monuments.set(key, parsed);
					if (this.disk) await this.disk.setJson(ref.mapid, "monuments", parsed);
					return parsed;
				}
				// Back off for the same reason the image path does: the caller is a
				// dashboard retry loop, and a key that is out of budget or revoked
				// must not turn into a hot outbound loop for as long as a tab is open.
				this.negativeUntil.set(`mon|${key}`, Date.now() + this.negativeMs);
				if (this.log) {
					this.log.warn(
						`rustmaps monuments unavailable (${failure}) for map ${ref.mapid} - ` +
							`retrying in ${Math.round(this.negativeMs / 1000)}s`,
					);
				}
				return null;
			} finally {
				this.inflightMonuments.delete(key);
			}
		})();
		this.inflightMonuments.set(key, p);
		return p;
	}
}

async function defaultFetchMonumentsJson(mapid, apiKey) {
	const res = await fetch(`${API_BASE}/${encodeURIComponent(mapid)}`, {
		headers: {
			"X-API-Key": apiKey,
			"User-Agent": "rustplus-mono/1.0 (+live-dashboard map features)",
		},
	});
	if (!res.ok) {
		// 401 = bad/missing key, 404 = map RustMaps has never rendered, 429 = over
		// budget. All are "no markers"; naming the status is what makes the log
		// line actionable.
		throw new Error(`rustmaps api ${res.status}`);
	}
	return res.json();
}

async function defaultFetchImage(url) {
	const res = await fetch(url, {
		headers: { "User-Agent": "rustplus-mono/1.0 (+live-dashboard overlay)" },
	});
	if (!res.ok) return null;
	return Buffer.from(await res.arrayBuffer());
}

module.exports = {
	RustMapsOverlays,
	parseRustMapsRef,
	layerUrl,
	isKnownLayer,
	LAYER_FILES,
	CDN_BASE,
	API_BASE,
	SITE_MAP_BASE,
	RUSTMAPS_FETCH_SHELVED,
};
