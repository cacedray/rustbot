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

	const first = new RustMapsOverlays({ disk: new RustMapsDiskCache({ dir }), fetchImage });
	assert.ok(await first.getLayer("nodes", ctx()));
	assert.ok(await first.getLayer("nodes", ctx()));
	assert.equal(cdnCalls, 1);
	assert.equal(bmCalls, 1);
	first.disk.flushRefs();

	// Redeploy: brand new process state, same volume.
	const second = new RustMapsOverlays({ disk: new RustMapsDiskCache({ dir }), fetchImage });
	const got = await second.getLayer("nodes", ctx());
	assert.ok(got && got.equals(Buffer.from([9, 9, 9])), "served from disk");
	assert.equal(cdnCalls, 1, "restart must NOT re-download the map");
	assert.equal(bmCalls, 1, "restart must NOT re-ask BattleMetrics either");
});

test("a WIPE (new mapid) does fetch again — the mapid is the TTL", async () => {
	const dir = tmpDir();
	let cdnCalls = 0;
	const ov = new RustMapsOverlays({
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
