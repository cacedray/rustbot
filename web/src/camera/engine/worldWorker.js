// The map file, off the page's thread: downloads AppInfo.levelUrl, reads it once, then answers terrain questions.
// Messages in:  { op: "load", url }  and  { id, op: "patch" | "ring" | "prefabsNear" | "biomeAt" | "heightAt", ...args }.
// Messages out: { type: "progress", loaded, total }, { type: "ready", size, prefabs, version }, { type: "error", error },
//               { id, result } or { id, error }. Patches go back as transferred typed arrays (no copy).
import { World } from "./world.js";
import { buildRing } from "./terrainMesh.js";

let world = null, loadingUrl = null, generation = 0;
let waiters = [];
const ready = () => (world ? Promise.resolve(world) : new Promise((resolve, reject) => waiters.push({ resolve, reject })));

async function download(url, gen) {
	const r = await fetch(url);
	if (!r.ok) throw new Error(`map download HTTP ${r.status}`);
	const total = +(r.headers.get("content-length") || 0);
	if (!r.body || !total) { const buf = new Uint8Array(await r.arrayBuffer()); self.postMessage({ type: "progress", loaded: buf.length, total: buf.length }); return buf; }
	// Into one array of the announced size: no list of chunks to join afterwards.
	const out = new Uint8Array(total), reader = r.body.getReader();
	let loaded = 0, told = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (gen !== generation) { reader.cancel().catch(() => {}); throw new Error("superseded"); }
		if (loaded + value.length > total) throw new Error("map is longer than announced");
		out.set(value, loaded); loaded += value.length;
		const now = Date.now();
		if (now - told > 150) { told = now; self.postMessage({ type: "progress", loaded, total }); }
	}
	self.postMessage({ type: "progress", loaded, total });
	return loaded === total ? out : out.subarray(0, loaded);
}

async function load(url) {
	if (url === loadingUrl) return;
	loadingUrl = url; world = null;
	const gen = ++generation;
	try {
		const file = await download(url, gen);
		if (gen !== generation) return;
		const t0 = Date.now(), w = new World(file);
		if (gen !== generation) return;
		world = w;
		self.postMessage({ type: "ready", size: w.size, prefabs: w.prefabs.length, version: w.version, ms: Date.now() - t0 });
		for (const x of waiters) x.resolve(w);
		waiters = [];
	} catch (e) {
		if (gen !== generation) return;
		loadingUrl = null;
		const error = String((e && e.message) || e);
		self.postMessage({ type: "error", error });
		for (const x of waiters) x.reject(new Error(error));
		waiters = [];
	}
}

self.onmessage = async (e) => {
	const m = e.data;
	if (m.op === "load") { load(m.url); return; }
	try {
		const w = await ready();
		let result, transfer = [];
		if (m.op === "patch") {
			result = w.patch(+m.x, +m.z, +m.half, Math.max(1, +m.stride || 1));
			transfer = [result.header.buffer, result.heights.buffer, result.splat.buffer, result.holes.buffer];
			if (result.water) transfer.push(result.water.buffer);
		} else if (m.op === "ring") { // the triangles of one ground ring, ready to draw (terrainMesh.js)
			result = buildRing(w.patch(+m.x, +m.z, +m.half, Math.max(1, +m.stride || 1)), !!m.cut, m.hole || null);
			transfer = [result.pos.buffer, result.normal.buffer, result.sa.buffer, result.sb.buffer, result.index.buffer, result.heights.buffer];
			if (result.water) transfer.push(result.water.pos.buffer, result.water.index.buffer);
		} else if (m.op === "prefabsNear") result = w.prefabsNear(+m.x, +m.z, +m.r || 300, +m.limit || 0);
		else if (m.op === "biomeAt") result = { biome: w.biomeAt(+m.x, +m.z), ground: w.heightAt(+m.x, +m.z) };
		else if (m.op === "heightAt") result = w.heightAt(+m.x, +m.z);
		else throw new Error("unknown request " + m.op);
		self.postMessage({ id: m.id, result }, transfer);
	} catch (err) { self.postMessage({ id: m.id, error: String((err && err.message) || err) }); }
};
