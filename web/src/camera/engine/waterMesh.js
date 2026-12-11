// The surface of rivers and lakes for one ground ring, built inside worldWorker.js next to the ground itself
// (terrainMesh.js). The sea is one big plane at zero (water.js); inland water lies higher, at the level the map file's
// water layer gives for each spot, so it needs triangles of its own.
// p: one patch of the map (World.patch, with p.water). hole: as for the ground, quads a finer ring covers are left out.
// Returns { pos, index } in three.js coordinates (z is the negated Rust z), or null when the patch is dry.
const NO_WATER = -500, DRY = -400;
const MIN_DEPTH = 0.02; // a quad needs this much water over the ground somewhere, or it only ever lies under it
const SEA = 0.1; // the last stretch of a river mouth is the sea's own plane

export function buildWater(p, hole) {
	const wet = p.water; if (!wet) return null;
	const head = p.header, x0 = head[0], z0 = head[1], step = head[2], n = head[3], ground = p.heights;
	// The layer stops just past the bank. One more row of vertices at the neighbours' level carries the surface INTO
	// the bank, so the waterline is where the ground cuts it and not a stair of whole quads.
	const level = new Float32Array(n * n);
	let any = false;
	for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
		const o = j * n + i; let lv = wet[o];
		if (lv > DRY) any = true;
		else for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
			const a = i + di, b = j + dj; if (a < 0 || b < 0 || a >= n || b >= n) continue;
			const v = wet[b * n + a]; if (v > lv) lv = v;
		}
		level[o] = lv;
	}
	if (!any) return null;
	const slot = new Int32Array(n * n).fill(-1), pos = [], index = [];
	const vertex = (o) => {
		if (slot[o] < 0) { slot[o] = pos.length / 3; pos.push(x0 + (o % n) * step, level[o], -(z0 + Math.floor(o / n) * step)); }
		return slot[o];
	};
	for (let j = 0; j < n - 1; j++) for (let i = 0; i < n - 1; i++) {
		const a = j * n + i, b = a + 1, c = a + n, d = c + 1;
		if (level[a] <= DRY || level[b] <= DRY || level[c] <= DRY || level[d] <= DRY) continue;
		let deep = false, top = NO_WATER;
		for (const o of [a, b, c, d]) { if (wet[o] > DRY && wet[o] - ground[o] > MIN_DEPTH) deep = true; if (level[o] > top) top = level[o]; }
		if (!deep || top < SEA) continue;
		if (hole) { const qx = x0 + i * step, qz = z0 + j * step; if (qx >= hole[0] && qx + step <= hole[1] && qz >= hole[2] && qz + step <= hole[3]) continue; }
		const va = vertex(a), vb = vertex(b), vc = vertex(c), vd = vertex(d);
		index.push(va, vb, vc, vb, vd, vc);
	}
	if (!index.length) return null;
	return { pos: new Float32Array(pos), index: new Uint32Array(index) };
}
