const { test } = require("node:test");
const assert = require("node:assert");
const { RustMapsLinks, parseRustMapsId } = require("./rustmapsLink.js");

// A trimmed BM /servers/{id} body (real shape, 2026-07-30 Rustafied EU Long).
const bmBody = (thumb, url, world) => ({
	data: {
		attributes: {
			details: { rust_maps: { thumbnailUrl: thumb, url, ...(world || {}) } },
		},
	},
});
const MAPID = "11aff637284446358a3754554564b59a";
const THUMB = `https://content.rustmaps.com/maps/286/${MAPID}/thumbnail.webp`;
const URL_ = `https://rustmaps.com/map/${MAPID}`;

test("parseRustMapsId: mapid from thumbnailUrl", () => {
	assert.equal(parseRustMapsId(bmBody(THUMB, URL_)), MAPID);
});

test("parseRustMapsId: falls back to url when the thumb has no mapid", () => {
	assert.equal(parseRustMapsId(bmBody("https://x/y.webp", URL_)), MAPID);
});

test("parseRustMapsId: null on missing rust_maps / junk (never throws)", () => {
	assert.equal(parseRustMapsId(null), null);
	assert.equal(parseRustMapsId({}), null);
	assert.equal(parseRustMapsId({ data: { attributes: { details: {} } } }), null);
	assert.equal(parseRustMapsId("<html>cloudflare</html>"), null);
	assert.equal(parseRustMapsId(bmBody("", "")), null);
});

// The live 2026-07-30 failure: the tracker bound a neighbouring Facepunch
// server on the SAME IP (a 3750 world), so the dashboard drew that map's node
// heatmap over a 4500 map. Nothing errored — it just rendered the wrong world.
test("parseRustMapsId: refuses an id describing a DIFFERENT world", () => {
	const ours = { seed: 764813198, size: 4500 };
	const body = bmBody(THUMB, URL_, { seed: 366323230, size: 3750 }); // neighbour
	assert.equal(parseRustMapsId(body, ours), null, "wrong world must be refused");

	const right = bmBody(THUMB, URL_, { seed: 764813198, size: 4500 });
	assert.equal(parseRustMapsId(right, ours), MAPID);
});

test("parseRustMapsId: world guard fails CLOSED on missing/partial fields", () => {
	const ours = { seed: 764813198, size: 4500 };
	// BM listing carries no world at all -> cannot prove it's ours -> refuse.
	assert.equal(parseRustMapsId(bmBody(THUMB, URL_), ours), null);
	// Right size, wrong seed (same-size map from another server) -> refuse.
	assert.equal(parseRustMapsId(bmBody(THUMB, URL_, { seed: 1, size: 4500 }), ours), null);
	// Size-only knowledge still guards (seed unknown on our side).
	assert.ok(parseRustMapsId(bmBody(THUMB, URL_, { seed: 1, size: 4500 }), { size: 4500 }));
	assert.equal(
		parseRustMapsId(bmBody(THUMB, URL_, { seed: 1, size: 3750 }), { size: 4500 }),
		null,
	);
	// No expectation supplied -> unguarded (back-compat with the plain parse).
	assert.ok(parseRustMapsId(bmBody(THUMB, URL_)));
});

test("getMapUrl: one BM call per wipe, cached after", async () => {
	let bmCalls = 0;
	const links = new RustMapsLinks();
	const ctx = {
		wipeVersion: "w1",
		fetchServerDetail: async () => {
			bmCalls++;
			return bmBody(THUMB, URL_);
		},
	};

	assert.equal(await links.getMapUrl(ctx), URL_);
	assert.equal(await links.getMapUrl(ctx), URL_);
	assert.equal(bmCalls, 1, "the second viewer costs no BattleMetrics call");

	// A wipe mints a new fingerprint, which genuinely re-resolves.
	assert.equal(await links.getMapUrl({ ...ctx, wipeVersion: "w2" }), URL_);
	assert.equal(bmCalls, 2);
});

test("getMapUrl: concurrent callers share ONE in-flight BM call", async () => {
	let bmCalls = 0;
	const links = new RustMapsLinks();
	const ctx = {
		wipeVersion: "w1",
		fetchServerDetail: async () => {
			bmCalls++;
			await new Promise((r) => setTimeout(r, 5));
			return bmBody(THUMB, URL_);
		},
	};
	const [a, b] = await Promise.all([links.getMapUrl(ctx), links.getMapUrl(ctx)]);
	assert.equal(a, URL_);
	assert.equal(b, URL_);
	assert.equal(bmCalls, 1);
});

test("getMapUrl: a failed resolve is negative-cached, not retried per request", async () => {
	let bmCalls = 0;
	const links = new RustMapsLinks({ negativeMs: 10_000 });
	const ctx = {
		wipeVersion: "w1",
		fetchServerDetail: async () => {
			bmCalls++;
			throw new Error("gateway 503");
		},
	};
	assert.equal(await links.getMapUrl(ctx), null);
	for (let i = 0; i < 10; i++) assert.equal(await links.getMapUrl(ctx), null);
	assert.equal(bmCalls, 1, "a dashboard retry loop must not become a gateway loop");

	links.negativeUntil.set("w1", 0); // window elapsed
	assert.equal(await links.getMapUrl(ctx), null);
	assert.equal(bmCalls, 2);
});

test("getMapUrl: no wipe fingerprint yet -> null, and no BM call", async () => {
	let bmCalls = 0;
	const links = new RustMapsLinks();
	const url = await links.getMapUrl({
		wipeVersion: null,
		fetchServerDetail: async () => {
			bmCalls++;
			return bmBody(THUMB, URL_);
		},
	});
	assert.equal(url, null);
	assert.equal(bmCalls, 0);
});
