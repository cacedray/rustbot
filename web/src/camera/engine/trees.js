// Trees and bushes (instanced: one draw call per model, not per tree).
// The camera sends tree cells: 9 bytes per tree (prefab index, x, z, y, yaw, scale) inside a grid cell.
import * as THREE from "three";
import { pickLod, whenOk } from "./prefabs.js";

const DEG = Math.PI / 180;

function decodeCell(c) { // the cell's tree bytes arrive as base64 (or already as bytes)
	if (c.trees instanceof Uint8Array) return c.trees;
	const bin = atob(c.trees || ""), d = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) d[i] = bin.charCodeAt(i);
	return d;
}

export function createTrees(ctx) {
	const { scene, camera } = ctx, stats = ctx.stats, prefabs = ctx.assets.prefabs;
	let treeMeta = null, treeGroup = null, treeTimer = 0, treeBuild = 0, treeAt = null;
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
		const byUrl = new Map(); // url -> { mats: Matrix4[], near: distance of the closest use }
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
					const lod = pickLod(p.lods, dist * ctx.Q.lodBias); if (!lod) continue;
					let g = byUrl.get(lod.url); if (!g) { g = { mats: [], near: dist }; byUrl.set(lod.url, g); }
					g.mats.push(m.clone().multiply(p.matrix)); if (dist < g.near) g.near = dist;
				}
				count++;
			}
		}
		const group = new THREE.Group(), inst = new THREE.Matrix4();
		await Promise.all([...byUrl].map(([url, g]) => ctx.assets.loadGlb(url, g.near + 200).then((src) => {
			if (!src || build !== treeBuild) return;
			src.traverse((o) => {
				if (!o.isMesh || o.visible === false) return;
				const im = new THREE.InstancedMesh(o.geometry, o.material, g.mats.length);
				for (let i = 0; i < g.mats.length; i++) im.setMatrixAt(i, inst.multiplyMatrices(g.mats[i], o.matrixWorld));
				im.castShadow = o.castShadow; im.receiveShadow = true; im.frustumCulled = false; group.add(im);
			});
		})));
		if (build !== treeBuild || ctx.disposed) return;
		if (treeGroup) { scene.remove(treeGroup); freeInstances(treeGroup); }
		treeGroup = group; scene.add(group); treeAt = camera.position.clone(); stats.trees = count; ctx.invalidate();
	}
	// The instance buffers are the group's own; geometry and materials belong to the shared model and stay.
	function freeInstances(group) { for (const im of group.children) if (im.isInstancedMesh) im.dispose(); }
	function followCamera() { // the view moved far enough: rebuild around where it is now
		if (treeAt && treeAt.distanceTo(camera.position) > 60) { treeAt = camera.position.clone(); rebuildTrees(); }
	}
	function dispose() { clearTimeout(treeTimer); treeBuild++; if (treeGroup) freeInstances(treeGroup); }
	return { applyTrees, rebuildTrees, followCamera, dispose };
}
