const { test } = require("node:test");
const assert = require("node:assert");
const {
	RustMapsOverlays,
	parseRustMapsRef,
	layerUrl,
	isKnownLayer,
} = require("./rustmapsOverlay.js");

// These tests pass `disk: null` throughout. RustMapsOverlays defaults to a REAL
// on-disk cache (the whole point: one CDN download per map, ever), which would
// otherwise make them non-hermetic — a PNG written by an earlier run is served
// straight from disk and every "one CDN call" assertion counts zero. Persistence
// itself is covered in rustmapsDiskCache.test.js against a temp directory.

// A trimmed BM /servers/{id} body (real shape, 2026-07-30 Rustafied EU Long).
const bmBody = (thumb, url, world) => ({
	data: {
		attributes: {
			details: { rust_maps: { thumbnailUrl: thumb, url, ...(world || {}) } },
		},
	},
});
const THUMB =
	"https://content.rustmaps.com/maps/286/11aff637284446358a3754554564b59a/thumbnail.webp";
const URL_ = "https://rustmaps.com/map/11aff637284446358a3754554564b59a";

test("parseRustMapsRef: mapid + saveVersion from thumbnailUrl", () => {
	assert.deepEqual(parseRustMapsRef(bmBody(THUMB, URL_)), {
		mapid: "11aff637284446358a3754554564b59a",
		saveVersion: "286",
	});
});

test("parseRustMapsRef: falls back to url for the mapid when the thumb has none", () => {
	// thumb without the /maps/<sv>/<mapid>/ shape → saveVersion missing → null
	assert.equal(parseRustMapsRef(bmBody("https://x/y.webp", URL_)), null);
});

test("parseRustMapsRef: null on missing rust_maps / junk (never throws)", () => {
	assert.equal(parseRustMapsRef(null), null);
	assert.equal(parseRustMapsRef({}), null);
	assert.equal(parseRustMapsRef({ data: { attributes: { details: {} } } }), null);
	assert.equal(parseRustMapsRef("<html>cloudflare</html>"), null);
});

// The live 2026-07-30 failure: the tracker bound a neighbouring Facepunch
// server on the SAME IP (a 3750 world), so the dashboard drew that map's node
// heatmap over a 4500 map. Nothing errored — it just rendered the wrong world.
test("parseRustMapsRef: refuses a ref describing a DIFFERENT world", () => {
	const ours = { seed: 764813198, size: 4500 };
	const body = bmBody(THUMB, URL_, { seed: 366323230, size: 3750 }); // neighbour
	assert.equal(parseRustMapsRef(body, ours), null, "wrong world must be refused");

	const right = bmBody(THUMB, URL_, { seed: 764813198, size: 4500 });
	assert.deepEqual(parseRustMapsRef(right, ours), {
		mapid: "11aff637284446358a3754554564b59a",
		saveVersion: "286",
	});
});

test("parseRustMapsRef: world guard fails CLOSED on missing/partial fields", () => {
	const ours = { seed: 764813198, size: 4500 };
	// BM listing carries no world at all -> cannot prove it's ours -> refuse.
	assert.equal(parseRustMapsRef(bmBody(THUMB, URL_), ours), null);
	// Right size, wrong seed (same-size map from another server) -> refuse.
	assert.equal(
		parseRustMapsRef(bmBody(THUMB, URL_, { seed: 1, size: 4500 }), ours),
		null,
	);
	// Size-only knowledge still guards (seed unknown on our side).
	assert.ok(
		parseRustMapsRef(bmBody(THUMB, URL_, { seed: 1, size: 4500 }), { size: 4500 }),
	);
	assert.equal(
		parseRustMapsRef(bmBody(THUMB, URL_, { seed: 1, size: 3750 }), { size: 4500 }),
		null,
	);
	// No expectation supplied -> unguarded (back-compat with the plain parse).
	assert.ok(parseRustMapsRef(bmBody(THUMB, URL_)));
});

test("getLayer: a wrong-world ref is never cached, and no image is fetched", async () => {
	let cdnCalls = 0;
	const ov = new RustMapsOverlays({ fetchShelved: false,
		disk: null, // in-memory only: these assert CDN call counts (see below)
		negativeMs: 0, // re-resolve immediately so we can prove it isn't sticky
		fetchImage: async () => {
			cdnCalls++;
			return Buffer.from([1]);
		},
	});
	const ctx = {
		wipeVersion: "764813198:4500:1",
		expected: { seed: 764813198, size: 4500 },
		fetchServerDetail: async () => bmBody(THUMB, URL_, { seed: 366323230, size: 3750 }),
	};
	assert.equal(await ov.getLayer("nodes", ctx), null);
	assert.equal(cdnCalls, 0, "must not download another world's heatmap");
	assert.equal(ov.refs.size, 0, "a bad ref must not be cached for the wipe");

	// Once the resolution is corrected, the very next call works — the earlier
	// mismatch must not have poisoned anything.
	ctx.fetchServerDetail = async () =>
		bmBody(THUMB, URL_, { seed: 764813198, size: 4500 });
	assert.ok(Buffer.isBuffer(await ov.getLayer("nodes", ctx)));
	assert.equal(cdnCalls, 1);
});

test("layerUrl / isKnownLayer: allowlist only", () => {
	assert.equal(isKnownLayer("nodes"), true);
	assert.equal(isKnownLayer("../secret"), false);
	assert.equal(
		layerUrl("MID", "286", "nodes"),
		"https://content.rustmaps.com/maps/286/MID/nodes.png",
	);
	assert.equal(layerUrl("MID", "286", "../secret"), null);
});

test("getLayer: one BM call + one CDN GET per wipe, then cached", async () => {
	let bmCalls = 0;
	let cdnCalls = 0;
	const ov = new RustMapsOverlays({ fetchShelved: false,
		disk: null, // in-memory only: these assert CDN call counts (see below)
		fetchImage: async () => {
			cdnCalls++;
			return Buffer.from([1, 2, 3]);
		},
	});
	const ctx = {
		wipeVersion: "seed:4500:123",
		fetchServerDetail: async () => {
			bmCalls++;
			return bmBody(THUMB, URL_);
		},
	};
	const a = await ov.getLayer("nodes", ctx);
	const b = await ov.getLayer("nodes", ctx);
	assert.ok(Buffer.isBuffer(a) && a.equals(b));
	assert.equal(bmCalls, 1, "server detail resolved once per wipe");
	assert.equal(cdnCalls, 1, "CDN image fetched once per wipe");

	// A second layer reuses the resolved ref (no extra BM call).
	await ov.getLayer("hemp", ctx);
	assert.equal(bmCalls, 1, "ref cache shared across layers");
	assert.equal(cdnCalls, 2, "but each layer is its own image");
});

test("getLayer: concurrent callers share one in-flight fetch", async () => {
	let cdnCalls = 0;
	const ov = new RustMapsOverlays({ fetchShelved: false,
		disk: null, // in-memory only: these assert CDN call counts (see below)
		fetchImage: async () => {
			cdnCalls++;
			await new Promise((r) => setTimeout(r, 10));
			return Buffer.from([9]);
		},
	});
	const ctx = { wipeVersion: "v", fetchServerDetail: async () => bmBody(THUMB, URL_) };
	await Promise.all([ov.getLayer("nodes", ctx), ov.getLayer("nodes", ctx)]);
	assert.equal(cdnCalls, 1, "in-flight dedup");
});

test("getLayer: null when the server has no BM rust_maps (negative-cached)", async () => {
	let bmCalls = 0;
	const ov = new RustMapsOverlays({ fetchShelved: false,
		disk: null, // in-memory only: these assert CDN call counts (see below)
		fetchImage: async () => Buffer.from([1]),
	});
	const ctx = {
		wipeVersion: "v",
		fetchServerDetail: async () => {
			bmCalls++;
			return null; // gateway blocked / no match
		},
	};
	assert.equal(await ov.getLayer("nodes", ctx), null);
	assert.equal(await ov.getLayer("nodes", ctx), null);
	assert.equal(bmCalls, 1, "failed resolve is negative-cached, not retried immediately");
});

test("getLayer: unknown layer is refused without any fetch", async () => {
	let touched = false;
	const ov = new RustMapsOverlays({ fetchShelved: false,
		disk: null, // in-memory only: these assert CDN call counts (see below)
		fetchImage: async () => {
			touched = true;
			return Buffer.from([1]);
		},
	});
	const r = await ov.getLayer("../etc/passwd", {
		wipeVersion: "v",
		fetchServerDetail: async () => {
			touched = true;
			return bmBody(THUMB, URL_);
		},
	});
	assert.equal(r, null);
	assert.equal(touched, false);
});

test("getLayer: a failing CDN fetch is negative-cached, not retried every request", async () => {
	// The dashboard polls; without a backoff a down CDN became a hot outbound
	// retry loop for as long as the page stayed open — and silently.
	let cdnCalls = 0;
	const warnings = [];
	const ov = new RustMapsOverlays({ fetchShelved: false,
		disk: null, // in-memory only: these assert CDN call counts (see below)
		log: { warn: (m) => warnings.push(m) },
		fetchImage: async () => {
			cdnCalls++;
			throw new Error("ECONNRESET");
		},
	});
	const ctx = {
		wipeVersion: "764813198:4500:1",
		expected: { seed: 764813198, size: 4500 },
		fetchServerDetail: async () => bmBody(THUMB, URL_, { seed: 764813198, size: 4500 }),
	};
	assert.equal(await ov.getLayer("nodes", ctx), null);
	assert.equal(await ov.getLayer("nodes", ctx), null);
	assert.equal(await ov.getLayer("nodes", ctx), null);
	assert.equal(cdnCalls, 1, "one attempt, then backed off");
	assert.match(warnings.join(" "), /ECONNRESET/, "and it is diagnosable from the log");
});

// ---- the shelf (2026-08-04) ----------------------------------------------
// Everything above opts back IN with `fetchShelved: false`, because production
// is shelved. These prove the default, and that the one thing still allowed to
// resolve — the link-out — does not become collateral damage.

test("shelved by default: neither the CDN nor the v4 API is ever called", async () => {
	let cdnCalls = 0;
	let apiCalls = 0;
	const ov = new RustMapsOverlays({
		disk: null,
		apiKey: "a-key-that-must-not-be-used",
		fetchImage: async () => { cdnCalls++; return Buffer.from([1]); },
		fetchMonumentsJson: async () => { apiCalls++; return { data: { monuments: [] } }; },
	});
	let bmCalls = 0;
	const ctx = {
		wipeVersion: "764813198:4500:1",
		expected: { seed: 764813198, size: 4500 },
		fetchServerDetail: async () => {
			bmCalls++;
			return bmBody(THUMB, URL_, { seed: 764813198, size: 4500 });
		},
	};

	assert.equal(ov.fetchShelved, true, "production default is shelved");
	assert.equal(await ov.getLayer("nodes", ctx), null);
	assert.equal(await ov.getMonuments(ctx), null);
	assert.equal(cdnCalls, 0, "no request to content.rustmaps.com");
	assert.equal(apiCalls, 0, "no request to api.rustmaps.com");
	// Short-circuited BEFORE resolveRef, so a shelved layer costs no BM call
	// either — the ref is only paid for when something actually wants it.
	assert.equal(bmCalls, 0, "a shelved layer must not spend a BattleMetrics call");
});

test("getMapUrl still resolves, off the BM payload, with no rustmaps request", async () => {
	let cdnCalls = 0;
	let bmCalls = 0;
	const ov = new RustMapsOverlays({
		disk: null,
		fetchImage: async () => { cdnCalls++; return Buffer.from([1]); },
	});
	const ctx = {
		wipeVersion: "764813198:4500:1",
		expected: { seed: 764813198, size: 4500 },
		fetchServerDetail: async () => {
			bmCalls++;
			return bmBody(THUMB, URL_, { seed: 764813198, size: 4500 });
		},
	};

	assert.equal(
		await ov.getMapUrl(ctx),
		"https://rustmaps.com/map/11aff637284446358a3754554564b59a",
	);
	assert.equal(cdnCalls, 0, "the link costs nothing at rustmaps.com");
	assert.equal(bmCalls, 1);

	// Cached by wipeVersion: a second viewer is free.
	assert.equal(
		await ov.getMapUrl(ctx),
		"https://rustmaps.com/map/11aff637284446358a3754554564b59a",
	);
	assert.equal(bmCalls, 1, "one BM call per wipe, not per viewer");
});

test("getMapUrl: null (no button) when BM describes a DIFFERENT world", async () => {
	const ov = new RustMapsOverlays({ disk: null, negativeMs: 0 });
	assert.equal(
		await ov.getMapUrl({
			wipeVersion: "764813198:4500:1",
			expected: { seed: 764813198, size: 4500 },
			// Same IP, different Rust world — the exact mis-resolution that once
			// drew a 3750 heatmap over a 4500 map. A wrong LINK is the same bug.
			fetchServerDetail: async () => bmBody(THUMB, URL_, { seed: 1, size: 3750 }),
		}),
		null,
	);
});
