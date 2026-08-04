// The rustmaps.com link for a server's current map — the button under the live
// dashboard map.
//
// Nothing in this process talks to rustmaps.com. The map's rustmaps id is a
// content hash we cannot compute, but BattleMetrics carries it in its own server
// payload (`attributes.details.rust_maps`), and BM is a call we already make
// through the bm-gateway. So resolving the link costs ONE gateway call per wipe
// per server and zero requests to RustMaps.
//
// This file used to also fetch overlay PNGs off content.rustmaps.com (the ore
// node heatmap) and water wells / god rocks off their key-gated v4 API. Both
// were switched off 2026-08-04 and are now deleted; RUSTMAPS_API_KEY is unused.

const SITE_MAP_BASE = "https://rustmaps.com/map";

// Does this rust_maps block describe the world we are actually connected to?
// Fails CLOSED: a field we can't compare (missing on either side) counts as a
// mismatch, because linking the wrong map is worse than linking none.
function sameWorld(rm, expected) {
	if (expected.size != null && String(rm.size) !== String(expected.size)) return false;
	if (expected.seed != null && String(rm.seed) !== String(expected.seed)) return false;
	return true;
}

// Pull the rustmaps mapid out of a BM `GET /servers/{id}` body. It lives on
// `attributes.details.rust_maps`: thumbnailUrl embeds it as
// `/maps/<saveVersion>/<mapid>/thumbnail.webp`, and `url` carries it as a
// fallback. Returns null on anything unexpected (a server BM can't map, a
// Cloudflare HTML page, a shape change) — never throws.
//
// `expected` ({ seed, size } from our own getInfo) is the correctness guard, and
// it is not optional paranoia: a busy host runs MANY Rust servers on ONE IP
// (Facepunch had a 4500 and a 3750 world on ours), and the tracker resolves the
// BM server by IP — so a mis-resolution links a DIFFERENT map, which looks
// perfectly plausible and is completely wrong. Verified live 2026-07-30.
function parseRustMapsId(body, expected) {
	const rm =
		body &&
		body.data &&
		body.data.attributes &&
		body.data.attributes.details &&
		body.data.attributes.details.rust_maps;
	if (!rm || typeof rm !== "object") return null;
	if (expected && !sameWorld(rm, expected)) return null;
	const thumb = String(rm.thumbnailUrl || "").match(
		/\/maps\/\d+\/([0-9a-f]{16,})\//i,
	);
	if (thumb) return thumb[1];
	const url = String(rm.url || "").match(/\/map\/([0-9a-f]{16,})/i);
	return url ? url[1] : null;
}

// Caches the resolved map id per wipe, process-wide. The key is the wipe
// fingerprint (seed:size:wipeTime), so a wipe re-resolves and nothing else does.
class RustMapsLinks {
	constructor(opts = {}) {
		this.log = opts.log || null; // "why is there no button" is worth a line
		// ?? not ||: 0 is a meaningful value ("retry immediately", used by tests).
		this.negativeMs = opts.negativeMs ?? 5 * 60 * 1000;
		this.ids = new Map(); // wipeVersion -> mapid
		this.inflight = new Map(); // wipeVersion -> Promise
		this.negativeUntil = new Map(); // wipeVersion -> ts (retry-after a failed resolve)
	}

	/**
	 * The rustmaps.com page for THIS server's current map, or null.
	 *
	 * `ctx.fetchServerDetail` is an async () => BM body, called at most once per
	 * wipe (in-flight deduped); a failed resolve is negative-cached briefly so a
	 * dashboard retry loop cannot turn into a hot gateway loop.
	 *
	 * Null is a normal answer, not an error: BM may have no listing for this
	 * server, or its listing may describe a different world on the same IP. The
	 * dashboard simply hides the button.
	 */
	async getMapUrl(ctx) {
		const wipeVersion = ctx && ctx.wipeVersion;
		if (!wipeVersion) return null;
		const cached = this.ids.get(wipeVersion);
		if (cached) return `${SITE_MAP_BASE}/${cached}`;
		if (Date.now() < (this.negativeUntil.get(wipeVersion) || 0)) return null;
		if (this.inflight.has(wipeVersion)) return this.inflight.get(wipeVersion);
		const p = (async () => {
			let mapid = null;
			try {
				mapid = parseRustMapsId(await ctx.fetchServerDetail(), ctx.expected);
			} catch {
				mapid = null;
			}
			if (mapid) {
				this.ids.set(wipeVersion, mapid);
			} else {
				this.negativeUntil.set(wipeVersion, Date.now() + this.negativeMs);
				if (this.log) {
					this.log.warn(
						`no rustmaps map for ${wipeVersion} (BattleMetrics has no map, or its listing describes a different world) - link unavailable`,
					);
				}
			}
			this.inflight.delete(wipeVersion);
			return mapid ? `${SITE_MAP_BASE}/${mapid}` : null;
		})();
		this.inflight.set(wipeVersion, p);
		return p;
	}
}

module.exports = { RustMapsLinks, parseRustMapsId, SITE_MAP_BASE };
