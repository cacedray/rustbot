// The public Rust+ asset store: release index, manifest, prefab shards, models (GLB + KTX2 textures).
// Every path inside the store is relative to its root, so everything is resolved against assetBase: the store itself
// (https://files.facepunch.com/rustplus/) or any proxy that mirrors it.
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { makeKtx2Loader } from "./ktx2.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";

export const DEFAULT_ASSET_BASE = "https://files.facepunch.com/rustplus/";
export const DEFAULT_BASIS_PATH = "https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/basis/";
const WRAP = { 33071: THREE.ClampToEdgeWrapping, 33648: THREE.MirroredRepeatWrapping, 10497: THREE.RepeatWrapping };

// Frees the GPU side of everything under root: geometry, materials and their textures (each once, via seen).
export function freeObject(root, seen = new Set()) {
	const once = (x) => { if (!x || seen.has(x)) return false; seen.add(x); return true; };
	root.traverse((o) => {
		if (o.isInstancedMesh && once(o)) o.dispose();
		if (o.isBatchedMesh && once(o)) { o.dispose(); once(o.geometry); } // its geometry and textures are its own
		if (once(o.geometry)) o.geometry.dispose();
		if (o.customDepthMaterial && once(o.customDepthMaterial)) o.customDepthMaterial.dispose(); // its own shadow-pass material (scene.js ownDepth)
		for (const m of Array.isArray(o.material) ? o.material : o.material ? [o.material] : []) {
			if (!once(m)) continue;
			for (const v of Object.values(m)) if (v && v.isTexture && once(v)) v.dispose();
			m.dispose();
		}
	});
}

export function createAssets(ctx) {
	const { renderer, Q, SOFTWARE } = ctx, stats = ctx.stats;
	const base = new URL(ctx.opts.assetBase || DEFAULT_ASSET_BASE, location.href).href;
	const url = (rel) => new URL(rel, base).href;
	const fetchOk = async (rel) => { const r = await fetch(url(rel)); if (!r.ok) throw new Error(`${rel}: HTTP ${r.status}`); return r; };
	const fetchJson = async (rel) => (await fetchOk(rel)).json();
	const fetchBuffer = async (rel) => (await fetchOk(rel)).arrayBuffer();

	const ktx2 = makeKtx2Loader({ transcoderPath: ctx.opts.basisPath || DEFAULT_BASIS_PATH, workerUrl: ctx.opts.ktx2WorkerUrl }).detectSupport(renderer);
	const texCache = new Map();
	// One GPU texture per file, however many models use it (the stock loader makes one per model).
	function sharedTextures(parser) {
		return {
			name: "KHR_texture_basisu",
			loadTexture(index) {
				const json = parser.json, def = json.textures[index];
				const ext = def.extensions && def.extensions.KHR_texture_basisu;
				if (!ext) return null;
				const img = json.images[ext.source];
				if (!img.uri) return parser.loadTextureImage(index, ext.source, ktx2);
				const texUrl = new URL(img.uri, new URL(parser.options.path, location.href)).href;
				const samp = (json.samplers || [])[def.sampler] || {};
				const key = `${texUrl}|${samp.wrapS || 10497}|${samp.wrapT || 10497}`;
				let p = texCache.get(key);
				if (!p) {
					p = ktx2.loadAsync(texUrl).then((tex) => {
						tex.flipY = false; tex.wrapS = WRAP[samp.wrapS] || THREE.RepeatWrapping; tex.wrapT = WRAP[samp.wrapT] || THREE.RepeatWrapping;
						tex.anisotropy = 4; tex.needsUpdate = true; return tex;
					});
					texCache.set(key, p);
				}
				return p;
			},
		};
	}
	const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).setKTX2Loader(ktx2);
	loader.register(sharedTextures);

	function prepare(root) {
		root.traverse((o) => {
			if (!o.isMesh) return;
			o.castShadow = true; o.receiveShadow = true;
			for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
				const ext = (m.userData && m.userData.gltfExtensions) || {};
				if (ext.RUST_shadowOnly) { if (Q.shadows) { m.colorWrite = false; m.depthWrite = false; o.receiveShadow = false; } else o.visible = false; }
				if (ext.RUST_noShadow) o.castShadow = false;
				// Cut-out leaves, grass and fences: with the multisampled picture the cut edge is smoothed over the samples
				// instead of being in or out per pixel, so thin leaves and wires stop sparkling as the view moves.
				if (m.alphaTest > 0 && !SOFTWARE) m.alphaToCoverage = true;
				// three draws a see-through two-sided material in two passes and rebuilds its program twice every frame to
				// do it; one pass looks the same on the thin glass and foliage cards this applies to
				if (m.transparent && m.side === THREE.DoubleSide) m.forceSinglePass = true;
				if (ext.RUST_decal) { m.polygonOffset = true; m.polygonOffsetFactor = -1; m.polygonOffsetUnits = -4; o.castShadow = false; }
			}
		});
	}

	// Download queue: a few at a time, always the most important waiting one next
	// (the camera's own entities before scenery, near before far).
	const MAX_ACTIVE = SOFTWARE ? 3 : 8;
	let active = 0; const waiting = [];
	function pump() {
		while (active < MAX_ACTIVE && waiting.length) {
			let best = 0; for (let i = 1; i < waiting.length; i++) if (waiting[i].job.prio < waiting[best].job.prio) best = i;
			const w = waiting.splice(best, 1)[0]; active++; w.start();
		}
	}
	const glbs = new Map(); // relative path -> { promise, prio }
	const sources = []; // every loaded model: what is drawn are clones sharing their geometry and materials
	function loadGlb(rel, prio) {
		let job = glbs.get(rel);
		if (job) { if (prio < job.prio) job.prio = prio; return job.promise; }
		job = { prio, promise: null };
		stats.glbPending++;
		job.promise = new Promise((start) => { waiting.push({ job, start }); pump(); })
			.then(() => (ctx.disposed ? Promise.reject(new Error("viewer disposed")) : loader.loadAsync(url(rel))))
			.then((g) => (ctx.disposed ? g : ctx.layers.apply(g).then(() => g))) // the materials the game mixes from several textures (layers.js)
			.then((g) => {
				if (ctx.disposed) { freeObject(g.scene); return null; } // arrived after the viewer was closed
				stats.glbOk++; prepare(g.scene); g.scene.updateMatrixWorld(true); sources.push(g.scene); return g.scene;
			}, (e) => { if (!ctx.disposed) { stats.glbFail++; stats.err = String(e.message || e).slice(0, 120); } return null; })
			.finally(() => { stats.glbPending--; active--; pump(); });
		glbs.set(rel, job);
		return job.promise;
	}

	// The release index lists one asset build per game build: the newest one not newer than the server's build is
	// the one whose models match what the server runs.
	let manifest = null, manifestP = null;
	const prefabs = {}; const shardLoads = new Map();
	function loadManifest() {
		if (!manifestP) {
			manifestP = (async () => {
				const index = await fetchJson("release.json"), date = ctx.buildDate || 0;
				const build = (date > 0 ? index.builds.find((b) => b.date <= date) : null) || index.builds[0];
				manifest = await fetchJson(build.manifest);
				return manifest;
			})();
			manifestP.catch(() => { manifestP = null; }); // a failed download is tried again next time
		}
		return manifestP;
	}
	function loadShard(i) {
		let p = shardLoads.get(i);
		if (!p) { p = fetchJson(manifest.prefabShards[i]).then((j) => { Object.assign(prefabs, j.prefabs); }); shardLoads.set(i, p); }
		return p;
	}
	async function ensurePrefabs(ids) {
		await loadManifest();
		const seen = new Set(); let todo = [...ids];
		while (todo.length) {
			const t = todo.filter((i) => !seen.has(i)); t.forEach((i) => seen.add(i));
			await Promise.all([...new Set(t.map((i) => i % manifest.prefabShards.length))].map(loadShard));
			todo = t.flatMap((i) => { const n = prefabs[i]; return n ? [...(n.children || []).filter((c) => !c.entity).map((c) => c.id), ...Object.values(n.variants || {}), ...(n.conditionalModels || []).map((c) => c.id).filter((x) => x)] : []; });
		}
	}
	const loadTexture = (rel) => ktx2.loadAsync(url(rel));

	function dispose() {
		const seen = new Set();
		for (const s of sources) freeObject(s, seen);
		sources.length = 0;
		for (const p of texCache.values()) p.then((t) => t.dispose(), () => {});
		ktx2.dispose();
	}
	return { url, fetchJson, fetchBuffer, loadGlb, loadManifest, ensurePrefabs, loadTexture, prefabs, manifestRef: () => manifest, dispose };
}
