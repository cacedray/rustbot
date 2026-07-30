const { test } = require("node:test");
const assert = require("node:assert");
const {
	RustMapsOverlays,
	parseRustMapsRef,
	layerUrl,
	isKnownLayer,
} = require("./rustmapsOverlay.js");

// A trimmed BM /servers/{id} body (real shape, 2026-07-30 Rustafied EU Long).
const bmBody = (thumb, url) => ({
	data: { attributes: { details: { rust_maps: { thumbnailUrl: thumb, url } } } },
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
	const ov = new RustMapsOverlays({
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
	const ov = new RustMapsOverlays({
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
	const ov = new RustMapsOverlays({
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
	const ov = new RustMapsOverlays({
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
