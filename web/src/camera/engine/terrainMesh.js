// The ground's triangles for one ring, built inside worldWorker.js. Building the detailed ring on the page (212,000
// vertices, their normals and 1.3 million indices) took 30 to 50 ms each time the ground re-centred, a visible stutter
// every ~100 m of flight; here it costs the page nothing.
// p: one patch of the map (World.patch). cutHoles: quads touching a hole in the map's alpha layer (cave mouths and
// such) are left out. hole = [x0, x1, z0, z1] in world metres: quads fully inside are left out (a finer ring covers
// them). Positions are in three.js coordinates (z is the negated Rust z).
import { buildWater } from "./waterMesh.js";

export function buildRing(p, cutHoles, hole) {
	const head = p.header, x0 = head[0], z0 = head[1], step = head[2], n = head[3];
	const heights = p.heights, splat = p.splat, holes = p.holes;
	const pos = new Float32Array(n * n * 3), normal = new Float32Array(n * n * 3), sa = new Uint8Array(n * n * 4), sb = new Uint8Array(n * n * 4);
	for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
		const o = j * n + i;
		pos[o * 3] = x0 + i * step; pos[o * 3 + 1] = heights[o]; pos[o * 3 + 2] = -(z0 + j * step);
		sa.set(splat.subarray(o * 8, o * 8 + 4), o * 4); sb.set(splat.subarray(o * 8 + 4, o * 8 + 8), o * 4);
		// the slope from the neighbouring heights (one-sided at the border): up is (-dh/dx, 1, dh/dz) in three.js axes
		const l = i > 0 ? o - 1 : o, r = i < n - 1 ? o + 1 : o, d = j > 0 ? o - n : o, u = j < n - 1 ? o + n : o;
		const gx = (heights[r] - heights[l]) / (((i < n - 1 ? 1 : 0) + (i > 0 ? 1 : 0)) * step || 1);
		const gz = (heights[u] - heights[d]) / (((j < n - 1 ? 1 : 0) + (j > 0 ? 1 : 0)) * step || 1);
		const k = 1 / Math.hypot(gx, 1, gz);
		normal[o * 3] = -gx * k; normal[o * 3 + 1] = k; normal[o * 3 + 2] = gz * k;
	}
	const idx = new Uint32Array((n - 1) * (n - 1) * 6); let k = 0;
	for (let j = 0; j < n - 1; j++) for (let i = 0; i < n - 1; i++) {
		const a = j * n + i, b = a + 1, c = a + n, d = c + 1;
		if (cutHoles && (holes[a] < 128 || holes[b] < 128 || holes[c] < 128 || holes[d] < 128)) continue;
		if (hole) { const qx = x0 + i * step, qz = z0 + j * step; if (qx >= hole[0] && qx + step <= hole[1] && qz >= hole[2] && qz + step <= hole[3]) continue; }
		idx[k++] = a; idx[k++] = b; idx[k++] = c; idx[k++] = b; idx[k++] = d; idx[k++] = c;
	}
	const water = buildWater(p, hole);
	return { water, pos, normal, sa, sb, index: idx.slice(0, k), heights, at: [x0, z0, step, n], bounds: [x0, x0 + (n - 1) * step, z0, z0 + (n - 1) * step], tris: k / 3 };
}
