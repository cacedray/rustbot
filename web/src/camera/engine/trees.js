// Trees and bushes (instanced: one draw call per model, not per tree).
// The camera sends tree cells: 9 bytes per tree (prefab index, x, z, y, yaw, scale) inside a grid cell.
import * as THREE from "three";
import { pickLod, whenOk } from "./prefabs.js";

const DEG = Math.PI / 180;
// The trees are rebuilt once the view is this far from where they were last built (a rebuild costs the page about a
// millisecond). Between two builds the view can be up to this much nearer to a tree than at the build, so the level
// of detail is picked for that nearest case: picked for the build position, with rebuilds every 60 m, whole stands of
// trees appeared (or got their detail) in one frame, up to 60 m late.
const FOLLOW = 25;
// Only trees this near can shade anything inside the sun's shadow box (scene.js: 130 m either way around a point 70 m
// ahead, so its corners are 240 m out; plus the way to the next rebuild); the rest are drawn without the shadow pass.
const SHADOW_NEAR = 250 + FOLLOW;

function decodeCell(c) { // the cell's tree bytes arrive as base64 (or already as bytes)
	if (c.trees instanceof Uint8Array) return c.trees;
	const bin = atob(c.trees || ""), d = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) d[i] = bin.charCodeAt(i);
	return d;
}

export function createTrees(ctx) {
	const { scene, camera } = ctx, stats = ctx.stats, prefabs = ctx.assets.prefabs;
	let treeMeta = null, treeTimer = 0, treeBuild = 0, treeAt = null;
	// One instanced mesh per model mesh (and per shadow / no shadow), kept from one rebuild to the next and only
	// refilled: new objects every time meant new buffers and a first-use program lookup for each, every 60 m.
	const treeGroup = new THREE.Group(); scene.add(treeGroup);
	const pool = new Map(); // source mesh uuid + "|s" (casts) or "|n" -> InstancedMesh
	const treeCells = new Map();
	function applyTrees(t) {
		treeMeta = t.meta; if (t.reset) treeCells.clear();
		for (const i of t.dropped || []) treeCells.delete(i);
		for (const c of t.cells) treeCells.set(c.index, { index: c.index, prefabIds: c.prefabIds, data: decodeCell(c) });
		clearTimeout(treeTimer); treeTimer = setTimeout(rebuildTrees, 400);
	}
	async function rebuildTrees() {
		if (!treeMeta || !ctx.world || ctx.disposed) return;
		const build = ++treeBuild, size = ctx.world.size, cs = treeMeta.cellSize, gs = treeMeta.gridSize;
		await ctx.assets.ensurePrefabs([...new Set([...treeCells.values()].flatMap((c) => c.prefabIds))]).catch(() => {});
		if (build !== treeBuild) return;
		const byUrl = new Map(); // url + shadow flag -> { url, shadow, mats: Matrix4[], near: distance of the closest use }
		const m = new THREE.Matrix4(), q = new THREE.Quaternion(), half = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI), pos = new THREE.Vector3(), scl = new THREE.Vector3(), e = new THREE.Euler();
		const pieceCache = new Map(); let count = 0;
		for (const c of treeCells.values()) {
			const x0 = (c.index % gs) * cs - size / 2, z0 = Math.floor(c.index / gs) * cs - size / 2, d = c.data;
			for (let o = 0; o + 9 <= d.length; o += 9) {
				const id = c.prefabIds[d[o]], prefab = prefabs[id]; if (!prefab) continue;
				const x = x0 + ((d[o + 1] | (d[o + 2] << 8)) / 65535) * cs, z = z0 + ((d[o + 3] | (d[o + 4] << 8)) / 65535) * cs, y = ((d[o + 5] | (d[o + 6] << 8)) / 65535) * 1000 - 500;
				pos.set(x, y, -z); const dist = pos.distanceTo(camera.position); if (dist > ctx.Q.trees) continue;
				const s = (d[o + 8] / 255) * 4 || 1;
				q.setFromEuler(e.set(0, -(d[o + 7] / 256) * 360 * DEG, 0, "YXZ")).multiply(half); scl.setScalar(s); m.compose(pos, q, scl);
				let pieces = pieceCache.get(id); if (!pieces) { pieces = []; ctx.prefabTools.collect(prefab, { grade: 0, skin: "0", ms: "0" }, new THREE.Matrix4(), pieces, 0, ctx.biome); pieceCache.set(id, pieces); }
				for (const p of pieces) {
					if (p.when && !whenOk(p.when, 0, 0)) continue;
					const lod = pickLod(p.lods, Math.max(0, dist - FOLLOW) * ctx.Q.lodBias); if (!lod) continue;
					const shadow = dist < SHADOW_NEAR, key = lod.url + (shadow ? "|s" : "|n");
					let g = byUrl.get(key); if (!g) { g = { url: lod.url, shadow, mats: [], near: dist }; byUrl.set(key, g); }
					g.mats.push(m.clone().multiply(p.matrix)); if (dist < g.near) g.near = dist;
				}
				count++;
			}
		}
		const inst = new THREE.Matrix4(), jobs = [];
		await Promise.all([...byUrl.values()].map((g) => ctx.assets.loadGlb(g.url, g.near + 200).then((src) => {
			if (src) src.traverse((o) => { if (o.isMesh && o.visible !== false) jobs.push({ o, g }); });
		})));
		if (build !== treeBuild || ctx.disposed) return;
		// all models are here: refill every instanced mesh in one go, so no frame shows half the old and half the new
		const used = new Set();
		for (const { o, g } of jobs) {
			const key = o.uuid + (g.shadow ? "|s" : "|n"), n = g.mats.length;
			let im = pool.get(key);
			if (!im || im.instanceMatrix.count < n) {
				if (im) { treeGroup.remove(im); freeInstances(im); }
				im = new THREE.InstancedMesh(o.geometry, o.material, Math.ceil(n * 1.3) + 8);
				im.castShadow = g.shadow && o.castShadow; im.receiveShadow = true; im.frustumCulled = false; ctx.gfx.ownDepth(im);
				pool.set(key, im); treeGroup.add(im);
			}
			for (let i = 0; i < n; i++) im.setMatrixAt(i, inst.multiplyMatrices(g.mats[i], o.matrixWorld));
			im.count = n; im.instanceMatrix.needsUpdate = true; im.visible = true; used.add(im);
		}
		for (const im of pool.values()) if (!used.has(im)) { im.count = 0; im.visible = false; }
		treeAt = camera.position.clone(); stats.trees = count; stats.counts.treeBuilds++; ctx.invalidate();
	}
	// The instance buffers and depth materials are the meshes' own; geometry and materials belong to the shared model.
	function freeInstances(im) { im.dispose(); im.customDepthMaterial.dispose(); }
	function followCamera() { // the view moved far enough: rebuild around where it is now
		if (treeAt && treeAt.distanceTo(camera.position) > FOLLOW) { treeAt = camera.position.clone(); rebuildTrees(); }
	}
	function dispose() { clearTimeout(treeTimer); treeBuild++; for (const im of pool.values()) freeInstances(im); pool.clear(); }
	return { applyTrees, rebuildTrees, followCamera, dispose };
}
