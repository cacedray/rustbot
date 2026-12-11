// The camera store's merge logic (docs/camera.md 4.4) over the in-memory file
// layer, with a hand-cranked clock and timers.

const test = require("node:test");
const assert = require("node:assert/strict");
const {
	CameraStore,
	makeMemoryFiles,
	cellIdOf,
	entityKey,
	wipeOf,
	createCameraStoreFromEnv,
} = require("./cameraStore.js");

const MAP_A = "https://files.facepunch.com/rust/maps/abc/proceduralmap.4500.111.map";
const MAP_B = "https://files.facepunch.com/rust/maps/def/proceduralmap.4500.222.map";

function setup(opts = {}) {
	let t = 1_000_000;
	const files = makeMemoryFiles();
	const timers = [];
	const store = new CameraStore({
		files,
		now: () => t,
		setTimer: (fn, ms) => {
			const h = { fn, ms };
			timers.push(h);
			return h;
		},
		clearTimer: (h) => {
			const i = timers.indexOf(h);
			if (i >= 0) timers.splice(i, 1);
		},
		...opts,
	});
	return { store, files, timers, advance: (ms) => (t += ms) };
}

const ent = (id, prefab, p, extra = {}) => ({ id: String(id), prefab, p, r: [0, 0, 0], scale: 1, ...extra });

test("cell id: 100 m squares from the south-west corner, off-map clamped to the edge", () => {
	assert.equal(cellIdOf(-2250, -2250, 4500), 0);
	assert.equal(cellIdOf(-2150.1, -2250, 4500), 0);
	assert.equal(cellIdOf(-2150, -2250, 4500), 1);
	assert.equal(cellIdOf(-2250, -2150, 4500), 45, "gridSize = ceil(4500/100) = 45");
	assert.equal(cellIdOf(2249, 2249, 4500), 45 * 45 - 1);
	assert.equal(cellIdOf(-9999, 0, 4500), cellIdOf(-2250, 0, 4500), "ocean beyond the map edge");
	// A 4250 map: gridSize 43, the last cell is a 50 m strip.
	assert.equal(cellIdOf(2124, 2124, 4250), 43 * 43 - 1);
});

test("entity key: prefab@x,y,z at 0.1 m; wipe = the map file name", () => {
	assert.equal(entityKey({ prefab: 7, p: [1.04, -2.06, 3] }), "7@1.0,-2.1,3.0");
	assert.equal(wipeOf(MAP_A), "proceduralmap.4500.111.map");
	assert.equal(wipeOf("http://x/dev/map/my%20map.map?x=1"), "my map.map");
	assert.equal(wipeOf(null), null);
});

test("views merge by key, ids are dropped, players never stored, the index tracks n/seenAt/bytes", async () => {
	const { store, files, timers, advance } = setup();
	await store.setWorld("b1", { levelUrl: MAP_A, size: 4500, buildDate: 1, branch: "release" });
	const cells = await store.addView("b1", [
		ent(1, 100, [0, 1, 0]),
		ent(2, 101, [0.5, 1, 0.5]),
		ent(3, 999, [1, 1, 1], { player: true, pl: {} }),
	]);
	assert.deepEqual(cells, [cellIdOf(0, 0, 4500)]);
	advance(1000);
	// Next session: same objects, new ids -> replaced, not doubled.
	await store.beginSession("b1");
	await store.addView("b1", [ent(10, 100, [0.01, 1, 0.04], { health: 0.5 })]);
	const [c] = await store.readCells("b1", [cellIdOf(0, 0, 4500)]);
	assert.equal(c.ents.length, 2);
	assert.ok(c.ents.every((e) => e.id === undefined), "ids are not stored");
	assert.ok(!c.ents.some((e) => e.prefab === 999), "no player");
	assert.equal(c.ents.find((e) => e.prefab === 100).health, 0.5, "the re-seen copy replaced the old one");
	const idx = await store.index("b1");
	assert.equal(idx.wipe, "proceduralmap.4500.111.map");
	assert.deepEqual(idx.world, { levelUrl: MAP_A, mapImageUrl: null, size: 4500, buildDate: 1, branch: "release" });
	assert.equal(idx.cells[c.id].n, 2);
	assert.equal(idx.cells[c.id].seenAt, 1_001_000);
	assert.equal(idx.cells[c.id].b, undefined, "byte counts stay inside the store");
	assert.ok(idx.bytes > 0);
	// Debounced: nothing on disk until the 5s timer fires (or a flush).
	assert.equal(files.files.size, 0);
	assert.equal(timers.length, 1);
	assert.equal(timers[0].ms, 5000);
	timers[0].fn();
	await store.flush("b1");
	assert.ok(files.files.has("b1/index.json"));
	assert.ok(files.files.has(`b1/cells/${c.id}.json`));
});

test("an object that moves inside one session replaces its own copy", async () => {
	const { store } = setup();
	await store.setWorld("b1", { levelUrl: MAP_A, size: 4500 });
	await store.addView("b1", [ent(5, 200, [0, 0, 0])]);
	await store.addView("b1", [ent(5, 200, [150, 0, 0])]); // into the next cell
	const out = await store.readCells("b1", [cellIdOf(0, 0, 4500), cellIdOf(150, 0, 4500)]);
	assert.deepEqual(
		out.map((c) => c.ents.length),
		[0, 1],
	);
});

test("5000 per cell: the least recently seen go first", async () => {
	const { store } = setup({ maxEntsPerCell: 3 });
	await store.setWorld("b1", { levelUrl: MAP_A, size: 4500 });
	await store.addView("b1", [ent(1, 1, [1, 0, 1]), ent(2, 2, [2, 0, 2]), ent(3, 3, [3, 0, 3])]);
	await store.addView("b1", [ent(1, 1, [1, 0, 1])]); // re-seen: now the newest
	await store.addView("b1", [ent(4, 4, [4, 0, 4])]);
	const [c] = await store.readCells("b1", [cellIdOf(0, 0, 4500)]);
	assert.deepEqual(c.ents.map((e) => e.prefab).sort(), [1, 3, 4]);
	assert.equal((await store.index("b1")).cells[c.id].n, 3);
});

test("a different map file wipes the bot's store first; the same file keeps it", async () => {
	const { store, files } = setup();
	await store.setWorld("b1", { levelUrl: MAP_A, size: 4500 });
	await store.addView("b1", [ent(1, 1, [0, 0, 0])]);
	await store.flush("b1");
	assert.deepEqual(await store.setWorld("b1", { levelUrl: MAP_A, size: 4500 }), {
		wiped: false,
		wipe: "proceduralmap.4500.111.map",
	});
	assert.equal(Object.keys((await store.index("b1")).cells).length, 1);
	const r = await store.setWorld("b1", { levelUrl: MAP_B, size: 4500 });
	assert.deepEqual(r, { wiped: true, wipe: "proceduralmap.4500.222.map" });
	const idx = await store.index("b1");
	assert.deepEqual(idx.cells, {});
	assert.equal(idx.wipe, "proceduralmap.4500.222.map");
	assert.ok(![...files.files.keys()].some((k) => k.startsWith("b1/cells/")), "old cells deleted");
});

test("the byte cap drops the oldest cells first, never the ones just written; deltas say null", async () => {
	const { store, advance } = setup({ maxBytesPerBot: 700 });
	await store.setWorld("b1", { levelUrl: MAP_A, size: 4500 });
	const far = (i) => [-2200 + i * 100, 0, -2200];
	for (let i = 0; i < 5; i++) {
		await store.addView("b1", [ent(i, 10 + i, far(i)), ent(100 + i, 50 + i, far(i))]);
		advance(1000);
	}
	const idx = await store.index("b1");
	assert.ok(idx.bytes <= 700, `bytes ${idx.bytes}`);
	const kept = Object.keys(idx.cells).map(Number).sort((a, b) => a - b);
	assert.ok(kept.includes(4), "the newest cell stays");
	assert.ok(!kept.includes(0), "the oldest cell went first");
	const delta = store.takeChanges("b1");
	assert.equal(delta.cells[0], null, "an evicted cell reads null in `changed`");
	assert.equal(store.takeChanges("b1"), null, "taken once");
});

test("trees land in the cell of their game index; index deltas and cameras", async () => {
	const { store } = setup();
	await store.setWorld("b1", { levelUrl: MAP_A, size: 4500 });
	await store.addTrees("b1", { cellSize: 100, gridSize: 45, radius: 500 }, [
		{ index: 1675, version: 3, prefabIds: [1, 2], trees: "AAAA" },
	]);
	await store.noteCamera("b1", { id: "drone4", pos: [1, 2, 3], controlFlags: 7 });
	await store.noteCamera("b1", { id: "cctv", pos: [4, 5, 6], controlFlags: 2 });
	const [c] = await store.readCells("b1", [1675]);
	assert.deepEqual(c.trees, { version: 3, prefabIds: [1, 2], trees: "AAAA" });
	assert.equal(c.ents.length, 0);
	const delta = store.takeChanges("b1");
	assert.deepEqual(delta.cells, { 1675: { n: 0, seenAt: 1_000_000 } });
	assert.deepEqual(
		delta.cameras.map((x) => [x.id, x.kind]),
		[
			["drone4", "drone"],
			["cctv", "turn"],
		],
	);
});

test("forget: ids or all; the world stays; an empty bot's index is {world: null}", async () => {
	const { store } = setup();
	assert.deepEqual(await store.index("nobody"), { world: null });
	await store.setWorld("b1", { levelUrl: MAP_A, size: 4500 });
	await store.addView("b1", [ent(1, 1, [0, 0, 0]), ent(2, 2, [500, 0, 500])]);
	await store.forget("b1", { ids: [cellIdOf(0, 0, 4500)] });
	assert.deepEqual(Object.keys((await store.index("b1")).cells), [String(cellIdOf(500, 500, 4500))]);
	await store.forget("b1", { all: true });
	const idx = await store.index("b1");
	assert.deepEqual(idx.cells, {});
	assert.equal(idx.world.levelUrl, MAP_A);
	assert.equal(idx.bytes, 0);
});

test("a store re-opened over the same files reads what was written", async () => {
	const { store, files } = setup();
	await store.setWorld("b1", { levelUrl: MAP_A, size: 4500 });
	await store.addView("b1", [ent(1, 1, [0, 0, 0])]);
	await store.flush();
	const again = new CameraStore({ files });
	const idx = await again.index("b1");
	assert.equal(Object.keys(idx.cells).length, 1);
	// Merging into a cell that is only on disk keeps what was there.
	await again.addView("b1", [ent(9, 2, [1, 0, 1])]);
	const [c] = await again.readCells("b1", [cellIdOf(0, 0, 4500)]);
	assert.equal(c.ents.length, 2);
});

test("env: memory without CAMERA_DATA_DIR, MB cap from CAMERA_MAX_MB_PER_BOT", () => {
	const s = createCameraStoreFromEnv({});
	assert.equal(s.files.kind, "memory");
	assert.equal(s.maxBytesPerBot, 64 * 1024 * 1024);
	const t = createCameraStoreFromEnv({ CAMERA_DATA_DIR: "/tmp/x", CAMERA_MAX_MB_PER_BOT: "2" });
	assert.equal(t.files.kind, "fs");
	assert.equal(t.maxBytesPerBot, 2 * 1024 * 1024);
});
