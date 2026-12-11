// What a team's cameras have seen, remembered per map cell (docs/camera.md 4.4).
//
// Why files and not Mongo: written far more often than read (a live camera
// sends ~10 views a second), disposable (a wipe empties it), re-creatable by
// scanning again, and large for a document store.
//
//   <dir>/<botId>/index.json
//   <dir>/<botId>/cells/<id>.json
//
// The merge logic here is pure over an injected file layer
// ({read, write, remove, list}, all async, paths relative and "/"-separated),
// so it is unit-tested without a disk. makeFsFiles() roots that layer at
// CAMERA_DATA_DIR; makeMemoryFiles() is what runs when the variable is unset
// (nothing survives a restart).
//
// A camera view only lists what its rays currently hit and the game drops
// things ~2.5s after they leave sight. The store ignores removals: that is the
// point of it. Players are never stored (owner decision; they are shown live only).

const fs = require("fs");
const path = require("path");

const CELL_SIZE = 100;
const DEFAULT_MAX_BYTES_PER_BOT = 64 * 1024 * 1024;
const DEFAULT_MAX_ENTS_PER_CELL = 5000;
const DEFAULT_WRITE_DELAY_MS = 5000;
// The per-session "this id was last filed under that key" map, so a moving
// object (a horse, a minicopter) replaces its own previous copy inside one
// session. Entity ids change between sessions, so it is never persisted.
const MAX_SESSION_IDS = 200000;

// ---------------- pure helpers ----------------

function gridSizeOf(size) {
	return Math.max(1, Math.ceil(Number(size) / CELL_SIZE));
}

// The game's own tree-cell grid: 100 m squares counted from the map's
// south-west corner. Positions off the map (the ocean around it) are filed
// under the nearest edge cell.
function cellIdOf(x, z, size) {
	const g = gridSizeOf(size);
	const half = Number(size) / 2;
	const clamp = (v) => Math.min(g - 1, Math.max(0, v));
	const cx = clamp(Math.floor((x + half) / CELL_SIZE));
	const cz = clamp(Math.floor((z + half) / CELL_SIZE));
	return cx + g * cz;
}

// Same object seen again (under a new id next session) replaces itself.
function entityKey(en) {
	const p = en.p || [0, 0, 0];
	return `${en.prefab}@${p.map((v) => Number(v).toFixed(1)).join(",")}`;
}

// The map file name is the wipe: a new world is a new file.
function wipeOf(levelUrl) {
	if (!levelUrl) return null;
	let last = String(levelUrl).split("?")[0].split("/").pop() || "";
	try {
		last = decodeURIComponent(last);
	} catch {
		// keep it as it came
	}
	return last || null;
}

function stripId(en) {
	const { id, ...rest } = en;
	return rest;
}

function emptyIndex() {
	return { wipe: null, world: null, cells: {}, cameras: [], bytes: 0 };
}

// ---------------- file layers ----------------

function makeMemoryFiles() {
	const files = new Map();
	return {
		kind: "memory",
		files,
		async read(rel) {
			return files.has(rel) ? files.get(rel) : null;
		},
		async write(rel, text) {
			files.set(rel, String(text));
		},
		// A file, or everything under a directory prefix.
		async remove(rel) {
			files.delete(rel);
			const prefix = rel.endsWith("/") ? rel : rel + "/";
			for (const k of [...files.keys()]) if (k.startsWith(prefix)) files.delete(k);
		},
		async list(rel) {
			const prefix = rel.endsWith("/") ? rel : rel + "/";
			const out = new Set();
			for (const k of files.keys()) if (k.startsWith(prefix)) out.add(k.slice(prefix.length).split("/")[0]);
			return [...out];
		},
	};
}

// Bot ids and cell ids become path segments: only plain names get through.
function safeRel(root, rel) {
	if (!/^[A-Za-z0-9_.:\-/]+$/.test(rel) || rel.split("/").some((s) => s === ".." || s === "")) {
		throw new Error("bad store path");
	}
	return path.join(root, ...rel.split("/"));
}

function makeFsFiles(root) {
	return {
		kind: "fs",
		root,
		async read(rel) {
			try {
				return await fs.promises.readFile(safeRel(root, rel), "utf8");
			} catch (err) {
				if (err && err.code === "ENOENT") return null;
				throw err;
			}
		},
		// Write-then-rename, so a crash mid-write never leaves half a JSON file.
		async write(rel, text) {
			const file = safeRel(root, rel);
			await fs.promises.mkdir(path.dirname(file), { recursive: true });
			const tmp = `${file}.tmp`;
			await fs.promises.writeFile(tmp, text);
			await fs.promises.rename(tmp, file);
		},
		async remove(rel) {
			await fs.promises.rm(safeRel(root, rel), { recursive: true, force: true });
		},
		async list(rel) {
			try {
				return await fs.promises.readdir(safeRel(root, rel));
			} catch (err) {
				if (err && err.code === "ENOENT") return [];
				throw err;
			}
		},
	};
}

// ---------------- the store ----------------

class CameraStore {
	constructor({
		files = makeMemoryFiles(),
		maxBytesPerBot = DEFAULT_MAX_BYTES_PER_BOT,
		maxEntsPerCell = DEFAULT_MAX_ENTS_PER_CELL,
		writeDelayMs = DEFAULT_WRITE_DELAY_MS,
		now = Date.now,
		setTimer = setTimeout,
		clearTimer = clearTimeout,
		log = null,
	} = {}) {
		this.files = files;
		this.maxBytesPerBot = maxBytesPerBot;
		this.maxEntsPerCell = maxEntsPerCell;
		this.writeDelayMs = writeDelayMs;
		this.now = now;
		this.setTimer = setTimer;
		this.clearTimer = clearTimer;
		this.log = log;
		// botId -> {index, cells: Map(id -> {id, seenAt, ents: Map(key -> ent), trees, bytes}),
		//           dirty: Set(id), indexDirty, timer, changes: {cells, cameras}, ids: Map}
		this.bots = new Map();
		// botId -> promise tail: every operation on one bot runs in order.
		this.chains = new Map();
	}

	_run(botId, fn) {
		const id = String(botId);
		const prev = this.chains.get(id) || Promise.resolve();
		const next = prev.then(() => fn(id));
		const tail = next.catch(() => {});
		this.chains.set(id, tail);
		tail.then(() => {
			if (this.chains.get(id) === tail) this.chains.delete(id);
		});
		return next;
	}

	async _bot(botId) {
		let b = this.bots.get(botId);
		if (b) return b;
		let index = emptyIndex();
		const text = await this.files.read(`${botId}/index.json`);
		if (text) {
			try {
				const parsed = JSON.parse(text);
				if (parsed && typeof parsed === "object") index = { ...emptyIndex(), ...parsed };
			} catch {
				// A torn index is worth less than the cells it lists; start over.
				if (this.log) this.log.warn(`camera store index of ${botId} unreadable - starting empty`);
			}
		}
		b = {
			index,
			cells: new Map(),
			dirty: new Set(),
			indexDirty: false,
			timer: null,
			changes: { cells: {}, cameras: false },
			ids: new Map(),
		};
		this.bots.set(botId, b);
		return b;
	}

	async _cell(b, botId, id) {
		let c = b.cells.get(id);
		if (c) return c;
		c = { id, seenAt: 0, ents: new Map(), trees: null, bytes: 0 };
		if (b.index.cells[id]) {
			const text = await this.files.read(`${botId}/cells/${id}.json`);
			if (text) {
				try {
					const parsed = JSON.parse(text);
					c.seenAt = Number(parsed.seenAt) || 0;
					for (const en of parsed.ents || []) c.ents.set(entityKey(en), en);
					if (parsed.trees) c.trees = parsed.trees;
					c.bytes = text.length;
				} catch {
					// unreadable cell: it is rebuilt from what is seen next
				}
			}
		}
		b.cells.set(id, c);
		return c;
	}

	_cellJson(c) {
		const out = { id: c.id, seenAt: c.seenAt, ents: [...c.ents.values()] };
		if (c.trees) out.trees = c.trees;
		return JSON.stringify(out);
	}

	_touch(b, c, botId) {
		const at = this.now();
		c.seenAt = at;
		const prev = b.index.cells[c.id];
		const bytes = this._cellJson(c).length;
		b.index.bytes = (b.index.bytes || 0) - ((prev && prev.b) || 0) + bytes;
		c.bytes = bytes;
		b.index.cells[c.id] = { n: c.ents.size, seenAt: at, b: bytes };
		b.changes.cells[c.id] = { n: c.ents.size, seenAt: at };
		b.dirty.add(c.id);
		b.indexDirty = true;
		this._arm(b, botId);
	}

	_arm(b, botId) {
		if (b.timer) return;
		b.timer = this.setTimer(() => {
			b.timer = null;
			this.flush(botId).catch((err) => {
				if (this.log) this.log.warn(`camera store write for ${botId} failed:`, err && err.message);
			});
		}, this.writeDelayMs);
		if (b.timer && b.timer.unref) b.timer.unref();
	}

	// Oldest cells go first once the bot is over its byte cap. The cells just
	// written (`keep`) are spared: dropping what was seen this second would
	// make a full store forget the live view.
	async _evict(b, botId, keep) {
		if ((b.index.bytes || 0) <= this.maxBytesPerBot) return;
		const order = Object.entries(b.index.cells)
			.filter(([id]) => !keep.has(Number(id)))
			.sort((x, y) => x[1].seenAt - y[1].seenAt);
		for (const [id] of order) {
			if ((b.index.bytes || 0) <= this.maxBytesPerBot) break;
			await this._dropCell(b, botId, Number(id));
		}
	}

	async _dropCell(b, botId, id) {
		const entry = b.index.cells[id];
		if (!entry) return;
		b.index.bytes = Math.max(0, (b.index.bytes || 0) - (entry.b || 0));
		delete b.index.cells[id];
		b.cells.delete(id);
		b.dirty.delete(id);
		b.changes.cells[id] = null;
		b.indexDirty = true;
		await this.files.remove(`${botId}/cells/${id}.json`);
		this._arm(b, botId);
	}

	// ---------------- public ----------------

	/**
	 * A live session read the world (getInfo). A different map file than the
	 * stored one is a wipe: the bot's whole store goes first. Resolves
	 * {wiped, wipe}.
	 */
	setWorld(botId, world) {
		return this._run(botId, async (id) => {
			const b = await this._bot(id);
			const wipe = wipeOf(world && world.levelUrl);
			let wiped = false;
			if (wipe && b.index.wipe && b.index.wipe !== wipe) {
				if (b.timer) this.clearTimer(b.timer);
				await this.files.remove(id);
				this.bots.delete(id);
				wiped = true;
			}
			const fresh = wiped ? await this._bot(id) : b;
			fresh.index.wipe = wipe || fresh.index.wipe;
			fresh.index.world = {
				levelUrl: (world && world.levelUrl) || null,
				mapImageUrl: (world && world.mapImageUrl) || null,
				size: Number(world && world.size) || 0,
				buildDate: Number(world && world.buildDate) || 0,
				branch: (world && world.branch) || "",
			};
			fresh.indexDirty = true;
			fresh.ids.clear();
			this._arm(fresh, id);
			return { wiped, wipe: fresh.index.wipe };
		});
	}

	// A new live session: entity ids from the last one mean nothing now.
	beginSession(botId) {
		return this._run(botId, async (id) => {
			const b = await this._bot(id);
			b.ids.clear();
		});
	}

	/**
	 * Merge one camera view's entities. Players are skipped; everything else is
	 * filed under its cell and key. Resolves the ids of the cells touched.
	 */
	addView(botId, ents) {
		return this._run(botId, async (id) => {
			const b = await this._bot(id);
			const size = b.index.world && b.index.world.size;
			if (!size) return [];
			const touched = new Map();
			for (const en of ents || []) {
				if (!en || en.player) continue;
				const p = en.p || [0, 0, 0];
				const cellId = cellIdOf(p[0], p[2], size);
				const key = entityKey(en);
				const c = await this._cell(b, id, cellId);
				// The same entity id seen elsewhere this session has moved:
				// its old copy goes.
				const prev = en.id != null ? b.ids.get(String(en.id)) : null;
				if (prev && (prev.cell !== cellId || prev.key !== key)) {
					const pc = b.cells.get(prev.cell) || (await this._cell(b, id, prev.cell));
					if (pc.ents.delete(prev.key)) touched.set(prev.cell, pc);
				}
				// Delete first so a re-seen object moves to the back: the cap
				// below drops from the front, the least recently seen.
				c.ents.delete(key);
				c.ents.set(key, stripId(en));
				while (c.ents.size > this.maxEntsPerCell) {
					const oldest = c.ents.keys().next().value;
					// A stale id pointing at it is harmless: deleting a missing key is a no-op.
					c.ents.delete(oldest);
				}
				if (en.id != null) {
					if (b.ids.size >= MAX_SESSION_IDS) b.ids.clear();
					b.ids.set(String(en.id), { cell: cellId, key });
				}
				touched.set(cellId, c);
			}
			for (const c of touched.values()) this._touch(b, c, id);
			await this._evict(b, id, new Set(touched.keys()));
			return [...touched.keys()];
		});
	}

	/**
	 * Merge tree cells (AppTreeCells). The game's index is mapped through the
	 * cell's position, so a game grid that ever differed from ours still lands
	 * in the right place. Dropped cells are ignored, like entity removals.
	 */
	addTrees(botId, meta, cells) {
		return this._run(botId, async (id) => {
			const b = await this._bot(id);
			const size = b.index.world && b.index.world.size;
			if (!size || !meta) return [];
			const grid = Number(meta.gridSize) || gridSizeOf(size);
			const cs = Number(meta.cellSize) || CELL_SIZE;
			const touched = new Map();
			for (const t of cells || []) {
				const x = (t.index % grid) * cs - size / 2 + cs / 2;
				const z = Math.floor(t.index / grid) * cs - size / 2 + cs / 2;
				const cellId = cellIdOf(x, z, size);
				const c = await this._cell(b, id, cellId);
				c.trees = { version: t.version, prefabIds: t.prefabIds || [], trees: t.trees || "" };
				touched.set(cellId, c);
			}
			for (const c of touched.values()) this._touch(b, c, id);
			await this._evict(b, id, new Set(touched.keys()));
			return [...touched.keys()];
		});
	}

	// A camera was subscribed: kind from its control flags (Movement 1 = drone,
	// Mouse 2 = turns, neither = fixed).
	noteCamera(botId, { id: cameraId, pos, controlFlags }) {
		return this._run(botId, async (id) => {
			const b = await this._bot(id);
			const kind = controlFlags & 1 ? "drone" : controlFlags & 2 ? "turn" : "fixed";
			const list = b.index.cameras.filter((c) => c.id !== cameraId);
			const old = b.index.cameras.find((c) => c.id === cameraId);
			list.push({
				id: String(cameraId),
				pos: pos || (old && old.pos) || null,
				kind,
				lastUsed: this.now(),
			});
			b.index.cameras = list.slice(-200);
			b.changes.cameras = true;
			b.indexDirty = true;
			this._arm(b, id);
		});
	}

	// The index as the browser gets it (the per-cell byte counts stay inside),
	// or {world: null} when this bot never saw anything.
	index(botId) {
		return this._run(botId, async (id) => {
			const b = await this._bot(id);
			return publicIndex(b.index);
		});
	}

	// Stored cells, for the browser's `cells` request. Unknown ids are skipped.
	readCells(botId, ids) {
		return this._run(botId, async (id) => {
			const b = await this._bot(id);
			const out = [];
			for (const raw of ids || []) {
				const cellId = Number(raw);
				if (!Number.isInteger(cellId) || !b.index.cells[cellId]) continue;
				const c = b.cells.get(cellId);
				if (c) {
					out.push(JSON.parse(this._cellJson(c)));
					continue;
				}
				const text = await this.files.read(`${id}/cells/${cellId}.json`);
				if (!text) continue;
				try {
					out.push(JSON.parse(text));
				} catch {
					// skipped
				}
			}
			return out;
		});
	}

	// Delete stored cells ({ids} or all). The world and its wipe stay known.
	forget(botId, { ids, all } = {}) {
		return this._run(botId, async (id) => {
			const b = await this._bot(id);
			if (all) {
				if (b.timer) this.clearTimer(b.timer);
				b.timer = null;
				await this.files.remove(`${id}/cells`);
				b.cells.clear();
				b.dirty.clear();
				b.ids.clear();
				b.index.cells = {};
				b.index.bytes = 0;
				b.index.cameras = [];
				b.indexDirty = true;
				b.changes = { cells: {}, cameras: false };
				this._arm(b, id);
				return;
			}
			for (const raw of ids || []) {
				const cellId = Number(raw);
				if (Number.isInteger(cellId)) await this._dropCell(b, id, cellId);
			}
			// The caller sends the whole index again; no delta needed.
			b.changes.cells = {};
		});
	}

	/**
	 * The index delta since the last call: {cells: {id: {n, seenAt} | null},
	 * cameras: [...]} (null = the cell was dropped by the byte cap), or null
	 * when nothing changed. Synchronous; reads what is already merged.
	 */
	takeChanges(botId) {
		const b = this.bots.get(String(botId));
		if (!b) return null;
		const cells = b.changes.cells;
		const cameras = b.changes.cameras;
		if (!Object.keys(cells).length && !cameras) return null;
		b.changes = { cells: {}, cameras: false };
		const out = { cells };
		out.cameras = cameras ? b.index.cameras.slice() : [];
		return out;
	}

	// Write every dirty cell and the index now. Also what a session end calls.
	flush(botId) {
		if (botId == null) {
			return Promise.all([...this.bots.keys()].map((id) => this.flush(id))).then(() => {});
		}
		return this._run(botId, async (id) => {
			const b = this.bots.get(id);
			if (!b) return;
			if (b.timer) {
				this.clearTimer(b.timer);
				b.timer = null;
			}
			for (const cellId of [...b.dirty]) {
				const c = b.cells.get(cellId);
				b.dirty.delete(cellId);
				if (c && b.index.cells[cellId]) await this.files.write(`${id}/cells/${cellId}.json`, this._cellJson(c));
			}
			if (b.indexDirty) {
				b.indexDirty = false;
				await this.files.write(`${id}/index.json`, JSON.stringify(b.index));
			}
		});
	}

	// After a session ends: written out and dropped from memory. A viewer
	// still on the page reads cells from the file layer.
	unload(botId) {
		return this.flush(botId).then(() =>
			this._run(botId, async (id) => {
				const b = this.bots.get(id);
				if (b && !b.dirty.size && !b.timer) b.cells.clear();
			}),
		);
	}

	// For /camera/stats: what is in memory only (no disk walk).
	stats(botId) {
		const b = this.bots.get(String(botId));
		if (!b) return null;
		return { cells: Object.keys(b.index.cells).length, bytes: b.index.bytes || 0 };
	}
}

function publicIndex(index) {
	if (!index || (!index.world && !Object.keys(index.cells || {}).length)) return { world: null };
	const cells = {};
	for (const [id, c] of Object.entries(index.cells || {})) cells[id] = { n: c.n, seenAt: c.seenAt };
	return {
		wipe: index.wipe || null,
		world: index.world || null,
		cells,
		cameras: (index.cameras || []).slice(),
		bytes: index.bytes || 0,
	};
}

// CAMERA_DATA_DIR set: files under it. Unset: memory only, nothing survives a
// restart. CAMERA_MAX_MB_PER_BOT caps each bot (64 default).
function createCameraStoreFromEnv(env = process.env, extra = {}) {
	const mb = Number(env.CAMERA_MAX_MB_PER_BOT);
	const maxBytesPerBot = Number.isFinite(mb) && mb > 0 ? Math.floor(mb * 1024 * 1024) : DEFAULT_MAX_BYTES_PER_BOT;
	const dir = env.CAMERA_DATA_DIR && String(env.CAMERA_DATA_DIR).trim();
	return new CameraStore({
		files: dir ? makeFsFiles(dir) : makeMemoryFiles(),
		maxBytesPerBot,
		...extra,
	});
}

module.exports = {
	CameraStore,
	createCameraStoreFromEnv,
	makeMemoryFiles,
	makeFsFiles,
	publicIndex,
	cellIdOf,
	gridSizeOf,
	entityKey,
	wipeOf,
	CELL_SIZE,
	DEFAULT_MAX_BYTES_PER_BOT,
	DEFAULT_MAX_ENTS_PER_CELL,
	DEFAULT_WRITE_DELAY_MS,
};
