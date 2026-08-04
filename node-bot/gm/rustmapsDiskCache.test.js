const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { RustMapsDiskCache } = require("./rustmapsDiskCache.js");
const { RustMapsOverlays } = require("./rustmapsOverlay.js");

function tmpDir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "rustmaps-test-"));
}

const bmBody = (world) => ({
	data: {
		attributes: {
			details: {
				rust_maps: {
					thumbnailUrl:
						"https://content.rustmaps.com/maps/286/11aff637284446358a3754554564b59a/thumbnail.webp",
					url: "https://rustmaps.com/map/11aff637284446358a3754554564b59a",
					...world,
				},
			},
		},
	},
});
const WORLD = { seed: 764813198, size: 4500 };
const WIPE = "764813198:4500:1783014132";

test("disk cache: PNG survives a round trip, and refs persist across instances", async () => {
	const dir = tmpDir();
	const a = new RustMapsDiskCache({ dir });
	await a.set("MAPID", "nodes", Buffer.from([1, 2, 3, 4]));
	a.putRef(WIPE, { mapid: "MAPID", saveVersion: "286" });
	a.flushRefs();

	// A fresh instance = a restarted process.
	const b = new RustMapsDiskCache({ dir });
	assert.deepEqual(b.getRef(WIPE), { mapid: "MAPID", saveVersion: "286" });
	const buf = await b.get("MAPID", "nodes");
	assert.ok(buf && buf.equals(Buffer.from([1, 2, 3, 4])));
});

test("disk cache: path traversal in mapid/layer cannot escape the directory", async () => {
	const dir = tmpDir();
	const c = new RustMapsDiskCache({ dir });
	const file = c.fileFor("../../etc/passwd", "nodes");
	assert.equal(path.dirname(path.resolve(file)), path.resolve(dir));
});

test("disk cache: prune drops files older than maxAge, keeps fresh ones", async () => {
	const dir = tmpDir();
	const c = new RustMapsDiskCache({ dir, maxAgeMs: 1000 });
	await c.set("OLD", "nodes", Buffer.from([1]));
	await c.set("NEW", "nodes", Buffer.from([2]));
	const old = c.fileFor("OLD", "nodes");
	const past = Date.now() - 60_000;
	fs.utimesSync(old, past / 1000, past / 1000);

	await c.prune();
	assert.equal(await c.get("OLD", "nodes"), null, "wiped-away map is gone");
	assert.ok(await c.get("NEW", "nodes"), "current map is kept");
});

test("disk cache: an unusable directory degrades to memory-only, never throws", async () => {
	// A file where the directory should be — mkdir fails.
	const base = tmpDir();
	const blocked = path.join(base, "blocked");
	fs.writeFileSync(blocked, "not a directory");
	const c = new RustMapsDiskCache({ dir: blocked });
	assert.equal(c.enabled, false);
	assert.equal(await c.get("MAPID", "nodes"), null);
	await c.set("MAPID", "nodes", Buffer.from([1])); // must not throw
	assert.equal(c.getRef(WIPE), null);
});

test("ONE CDN download per map, ever — a restart re-reads disk, not the CDN", async () => {
	const dir = tmpDir();
	let cdnCalls = 0;
	let bmCalls = 0;
	const fetchImage = async () => {
		cdnCalls++;
		return Buffer.from([9, 9, 9]);
	};
	const ctx = () => ({
		wipeVersion: WIPE,
		expected: WORLD,
		fetchServerDetail: async () => {
			bmCalls++;
			return bmBody(WORLD);
		},
	});

	const first = new RustMapsOverlays({ fetchShelved: false, disk: new RustMapsDiskCache({ dir }), fetchImage });
	assert.ok(await first.getLayer("nodes", ctx()));
	assert.ok(await first.getLayer("nodes", ctx()));
	assert.equal(cdnCalls, 1);
	assert.equal(bmCalls, 1);
	first.disk.flushRefs();

	// Redeploy: brand new process state, same volume.
	const second = new RustMapsOverlays({ fetchShelved: false, disk: new RustMapsDiskCache({ dir }), fetchImage });
	const got = await second.getLayer("nodes", ctx());
	assert.ok(got && got.equals(Buffer.from([9, 9, 9])), "served from disk");
	assert.equal(cdnCalls, 1, "restart must NOT re-download the map");
	assert.equal(bmCalls, 1, "restart must NOT re-ask BattleMetrics either");
});

test("a WIPE (new mapid) does fetch again — the mapid is the TTL", async () => {
	const dir = tmpDir();
	let cdnCalls = 0;
	const ov = new RustMapsOverlays({ fetchShelved: false,
		disk: new RustMapsDiskCache({ dir }),
		fetchImage: async () => {
			cdnCalls++;
			return Buffer.from([1]);
		},
	});
	await ov.getLayer("nodes", {
		wipeVersion: WIPE,
		expected: WORLD,
		fetchServerDetail: async () => bmBody(WORLD),
	});
	assert.equal(cdnCalls, 1);

	// New wipe: different wipeVersion AND a different mapid on the CDN path.
	const NEXT = { seed: 999, size: 4500 };
	await ov.getLayer("nodes", {
		wipeVersion: "999:4500:1790000000",
		expected: NEXT,
		fetchServerDetail: async () => ({
			data: {
				attributes: {
					details: {
						rust_maps: {
							thumbnailUrl:
								"https://content.rustmaps.com/maps/286/beefbeefbeefbeefbeefbeefbeefbeef/thumbnail.webp",
							url: "https://rustmaps.com/map/beefbeefbeefbeefbeefbeefbeefbeef",
							...NEXT,
						},
					},
				},
			},
		}),
	});
	assert.equal(cdnCalls, 2, "a wipe is the one thing that re-downloads");
});

// --- water wells + god rocks (RustMaps v4 API) -----------------------------
//
// The API is KEY-GATED and rate limited per minute, unlike the open content CDN,
// so "one call per map, ever" is a budget requirement here rather than a nicety.

const apiBody = (monuments, size = 4500) => ({ data: { size, monuments } });
const WELLS = [
	{ type: "Water Well A", coordinates: { x: 0, y: 0 } },
	{ type: "Large God Rock", coordinates: { x: 100, y: -100 } },
	{ type: "Launch Site", coordinates: { x: 5, y: 5 } },
];

test("ONE RustMaps API call per map, ever - a restart re-reads disk", async () => {
	const dir = tmpDir();
	let apiCalls = 0;
	let bmCalls = 0;
	const fetchMonumentsJson = async () => {
		apiCalls++;
		return apiBody(WELLS);
	};
	const ctx = () => ({
		wipeVersion: WIPE,
		expected: WORLD,
		fetchServerDetail: async () => {
			bmCalls++;
			return bmBody(WORLD);
		},
	});

	const first = new RustMapsOverlays({ fetchShelved: false,
		disk: new RustMapsDiskCache({ dir }),
		apiKey: "k",
		fetchMonumentsJson,
	});
	const got = await first.getMonuments(ctx());
	assert.equal(got.length, 2, "only wells and god rocks, not Launch Site");
	assert.deepEqual(got[0], { kind: "waterwell", label: "Water Well", x: 2250, y: 2250 });
	await first.getMonuments(ctx());
	assert.equal(apiCalls, 1, "second read is the memory tier");
	// Ref writes are debounced 2s; a real redeploy lands them via
	// BotManager.shutdown() -> disk.flushRefs(). Without this the next instance
	// starts with an empty index and re-asks BattleMetrics, which is exactly what
	// the last assertion below is here to catch.
	first.disk.flushRefs();

	// Redeploy: new process state, same volume.
	const second = new RustMapsOverlays({ fetchShelved: false,
		disk: new RustMapsDiskCache({ dir }),
		apiKey: "k",
		fetchMonumentsJson,
	});
	const again = await second.getMonuments(ctx());
	assert.equal(again.length, 2, "served from disk");
	assert.equal(apiCalls, 1, "a restart must NOT re-spend the API budget");
	assert.equal(bmCalls, 1, "and must NOT re-ask BattleMetrics either");
});

test("no API key configured = the feature is simply absent, never an error", async () => {
	let apiCalls = 0;
	const ov = new RustMapsOverlays({ fetchShelved: false,
		disk: null,
		apiKey: null,
		fetchMonumentsJson: async () => {
			apiCalls++;
			return apiBody(WELLS);
		},
	});
	assert.equal(
		await ov.getMonuments({
			wipeVersion: WIPE,
			expected: WORLD,
			fetchServerDetail: async () => bmBody(WORLD),
		}),
		null,
	);
	assert.equal(apiCalls, 0, "must not even try without a key");
});

test("an API failure is negative-cached, not retried on every dashboard poll", async () => {
	let apiCalls = 0;
	const ov = new RustMapsOverlays({ fetchShelved: false,
		disk: null,
		apiKey: "k",
		negativeMs: 60_000,
		fetchMonumentsJson: async () => {
			apiCalls++;
			throw new Error("rustmaps api 429");
		},
	});
	const ctx = () => ({
		wipeVersion: WIPE,
		expected: WORLD,
		fetchServerDetail: async () => bmBody(WORLD),
	});
	assert.equal(await ov.getMonuments(ctx()), null);
	assert.equal(await ov.getMonuments(ctx()), null);
	assert.equal(await ov.getMonuments(ctx()), null);
	assert.equal(apiCalls, 1, "a rate-limited key must not become a hot loop");
});

test("a body describing another world is refused rather than cached", async () => {
	const dir = tmpDir();
	const ov = new RustMapsOverlays({ fetchShelved: false,
		disk: new RustMapsDiskCache({ dir }),
		apiKey: "k",
		// 3750 world, but our getInfo says 4500: one IP, several Rust servers.
		fetchMonumentsJson: async () => apiBody(WELLS, 3750),
	});
	const got = await ov.getMonuments({
		wipeVersion: WIPE,
		expected: WORLD,
		fetchServerDetail: async () => bmBody(WORLD),
	});
	assert.equal(got, null, "another map's wells must never be drawn");
});

test("prune sweeps stale monument json but never refs.json", async () => {
	const dir = tmpDir();
	const c = new RustMapsDiskCache({ dir, maxAgeMs: 1000 });
	await c.setJson("OLD", "monuments", [{ kind: "waterwell", x: 1, y: 2 }]);
	c.putRef(WIPE, { mapid: "OLD", saveVersion: "286" });
	c.flushRefs();

	// Age BOTH past maxAge. refs.json is only rewritten when a new ref is
	// learned, so on a quiet stack it genuinely does get this old.
	const past = (Date.now() - 60_000) / 1000;
	fs.utimesSync(c.fileFor("OLD", "monuments", "json"), past, past);
	fs.utimesSync(c.refsFile, past, past);

	await c.prune();
	assert.equal(c.getJson("OLD", "monuments"), null, "stale map features dropped");
	assert.ok(fs.existsSync(c.refsFile), "refs.json must survive: it is the mapid index");
	assert.deepEqual(new RustMapsDiskCache({ dir }).getRef(WIPE), {
		mapid: "OLD",
		saveVersion: "286",
	});
});

test("json round trip survives a restart, and a corrupt file reads as a miss", async () => {
	const dir = tmpDir();
	const a = new RustMapsDiskCache({ dir });
	await a.setJson("MAPID", "monuments", [{ kind: "godrock", label: "Tiny God Rock", x: 1, y: 2 }]);
	assert.deepEqual(new RustMapsDiskCache({ dir }).getJson("MAPID", "monuments"), [
		{ kind: "godrock", label: "Tiny God Rock", x: 1, y: 2 },
	]);

	fs.writeFileSync(a.fileFor("MAPID", "monuments", "json"), "{ truncated");
	assert.equal(a.getJson("MAPID", "monuments"), null, "unparseable = refetch, not a crash");
});
