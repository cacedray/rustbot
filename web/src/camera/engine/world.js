// Rust .map reader: the file AppInfo.levelUrl points at. Browser port of the spike's Node reader: plain Uint8Array and
// DataView, no Buffer, no fs. It runs inside worldWorker.js so a 48 MB file never blocks the page.
// Layout (version 10): uint32 version, int64 timestamp, then an lz4net LZ4Stream of a
// protobuf WorldData { 1: size, 2: maps{1:name,2:data}, 3: prefabs{1:category,2:id,3:pos,4:rot,5:scale} }.

function lz4Block(src, sStart, sEnd, dst, dStart) {
	let s = sStart, d = dStart;
	while (s < sEnd) {
		const token = src[s++];
		let lit = token >> 4;
		if (lit === 15) { let b; do { b = src[s++]; lit += b; } while (b === 255); }
		if (lit) { dst.set(src.subarray(s, s + lit), d); s += lit; d += lit; }
		if (s >= sEnd) break;
		const off = src[s] | (src[s + 1] << 8); s += 2;
		let len = token & 15;
		if (len === 15) { let b; do { b = src[s++]; len += b; } while (b === 255); }
		len += 4;
		let m = d - off;
		if (off >= len) { dst.copyWithin(d, m, m + len); d += len; }
		else { for (let i = 0; i < len; i++) dst[d++] = dst[m++]; }
	}
	return d - dStart;
}

function varint(buf, p) {
	let v = 0, mul = 1, b;
	do { b = buf[p++]; v += (b & 127) * mul; mul *= 128; } while (b & 128);
	return [v, p];
}

// Two passes over the chunk headers: the first adds up the sizes so the whole world is inflated into one array,
// instead of a list of chunks that would then be copied again (twice the memory, on a file this big).
function inflate(file) {
	const version = new DataView(file.buffer, file.byteOffset, file.byteLength).getUint32(0, true);
	const start = version >= 10 ? 12 : 4;
	let p = start, total = 0;
	while (p < file.length) {
		let flags, orig, comp;
		[flags, p] = varint(file, p);
		[orig, p] = varint(file, p);
		if (flags & 1) [comp, p] = varint(file, p); else comp = orig;
		p += comp; total += orig;
	}
	const data = new Uint8Array(total);
	let d = 0;
	p = start;
	while (p < file.length) {
		let flags, orig, comp;
		[flags, p] = varint(file, p);
		[orig, p] = varint(file, p);
		if (flags & 1) [comp, p] = varint(file, p); else comp = orig;
		if (flags & 1) { const n = lz4Block(file, p, p + comp, data, d); if (n !== orig) throw new Error(`lz4 chunk gave ${n}, wanted ${orig}`); }
		else data.set(file.subarray(p, p + comp), d);
		p += comp; d += orig;
	}
	return { version, data };
}

function readVec(dv, buf, start, end) {
	const v = { x: 0, y: 0, z: 0 };
	let p = start;
	while (p < end) {
		const tag = buf[p++];
		if ((tag & 7) !== 5) break;
		const f = tag >> 3, val = dv.getFloat32(p, true); p += 4;
		if (f === 1) v.x = val; else if (f === 2) v.y = val; else if (f === 3) v.z = val;
	}
	return v;
}

function parse(file) {
	const { version, data } = inflate(file);
	const dv = new DataView(data.buffer, data.byteOffset, data.byteLength), text = new TextDecoder();
	const world = { version, size: 0, maps: {}, prefabs: [] };
	let p = 0;
	while (p < data.length) {
		let key; [key, p] = varint(data, p);
		const f = Math.floor(key / 8), wt = key % 8;
		if (wt === 0) { let v; [v, p] = varint(data, p); if (f === 1) world.size = v; continue; }
		if (wt === 5) { p += 4; continue; }
		if (wt === 1) { p += 8; continue; }
		if (wt !== 2) throw new Error("bad wire type " + wt + " at " + p);
		let len; [len, p] = varint(data, p);
		const s0 = p, s1 = p + len; p += len;
		if (f === 2) { // map
			let q = s0, name = "", bytes = null;
			while (q < s1) {
				let k; [k, q] = varint(data, q); let l; [l, q] = varint(data, q);
				if (k >> 3 === 1) name = text.decode(data.subarray(q, q + l)); else if (k >> 3 === 2) bytes = data.subarray(q, q + l);
				q += l;
			}
			world.maps[name] = bytes;
		} else if (f === 3) { // prefab
			let q = s0; const pf = { category: "", id: 0, pos: null, rot: null, scale: null };
			while (q < s1) {
				let k; [k, q] = varint(data, q);
				if ((k & 7) === 0) { let v; [v, q] = varint(data, q); if (k >> 3 === 2) pf.id = v; continue; }
				let l; [l, q] = varint(data, q); const a = q, b = q + l; q += l;
				const ff = k >> 3;
				if (ff === 1) pf.category = text.decode(data.subarray(a, b)); else if (ff === 3) pf.pos = readVec(dv, data, a, b); else if (ff === 4) pf.rot = readVec(dv, data, a, b); else if (ff === 5) pf.scale = readVec(dv, data, a, b);
			}
			world.prefabs.push(pf);
		}
	}
	return world;
}

// Copy to an aligned buffer first: a subarray of the inflated file can start on an odd byte.
function u16(buf, n) { return new Uint16Array(buf.slice(0, n * 2).buffer); }

export const NO_WATER = -500;

export class World {
	constructor(file) { // file: Uint8Array of the whole .map file
		const w = parse(file);
		this.version = w.version; this.size = w.size; this.prefabs = w.prefabs; this.mapNames = Object.fromEntries(Object.entries(w.maps).map(([k, v]) => [k, v.length]));
		// Every layer is copied out (slice), so the big inflated array is not kept alive by a view into it.
		const t = w.maps.terrain;
		this.res = Math.round(Math.sqrt(t.length / 2));
		this.heights = u16(t, this.res * this.res);
		const s = w.maps.splat;
		this.splatRes = Math.round(Math.sqrt(s.length / 8));
		this.splat = s.slice();
		const a = w.maps.alpha;
		if (a) { this.alphaRes = Math.round(Math.sqrt(a.length)); this.alpha = a.slice(); }
		const wt = w.maps.water;
		if (wt) { this.waterRes = Math.round(Math.sqrt(wt.length / 2)); this.water = u16(wt, this.waterRes * this.waterRes); }
		const bm = w.maps.biome;
		if (bm) { this.biomeRes = Math.round(Math.sqrt(bm.length / 5)); this.biomeChannels = Math.round(bm.length / (this.biomeRes * this.biomeRes)); this.biome = bm.slice(); }
		this.step = this.size / (this.res - 1);
	}
	// height in metres at heightmap cell (ix, iz)
	h(ix, iz) {
		ix = Math.max(0, Math.min(this.res - 1, ix)); iz = Math.max(0, Math.min(this.res - 1, iz));
		return this.heights[iz * this.res + ix] / 32766 * 1000 - 500; // stored as a short: 32766 = full height
	}
	heightAt(x, z) {
		const fx = (x + this.size / 2) / this.step, fz = (z + this.size / 2) / this.step;
		const ix = Math.floor(fx), iz = Math.floor(fz), tx = fx - ix, tz = fz - iz;
		return (this.h(ix, iz) * (1 - tx) + this.h(ix + 1, iz) * tx) * (1 - tz) + (this.h(ix, iz + 1) * (1 - tx) + this.h(ix + 1, iz + 1) * tx) * tz;
	}
	// Level of the inland water (rivers, lakes) at heightmap cell (ix, iz) in metres, or NO_WATER. The map's water layer
	// is stored like the heights; 0 means there is none (the sea is not in it). It reaches a hair past each bank.
	waterLevel(ix, iz) {
		if (!this.water) return NO_WATER;
		const r = this.waterRes, s = (r - 1) / (this.res - 1);
		const wx = Math.max(0, Math.min(r - 1, Math.round(ix * s))), wz = Math.max(0, Math.min(r - 1, Math.round(iz * s)));
		const v = this.water[wz * r + wx];
		return v ? v / 32766 * 1000 - 500 : NO_WATER;
	}
	// A square grid of heights + 8 splat weights per vertex, and the inland water level at each (NO_WATER where dry).
	// stride = heightmap cells per vertex. Returns { header Float32Array(8), heights Float32Array, splat Uint8Array, holes Uint8Array, water Float32Array | null }.
	patch(cx, cz, half, stride) {
		const c0x = Math.floor(((cx - half) + this.size / 2) / this.step / stride) * stride;
		const c0z = Math.floor(((cz - half) + this.size / 2) / this.step / stride) * stride;
		const n = Math.ceil((2 * half) / (this.step * stride)) + 1;
		const heights = new Float32Array(n * n), splat = new Uint8Array(n * n * 8), holes = new Uint8Array(n * n);
		const water = this.water ? new Float32Array(n * n).fill(NO_WATER) : null;
		// A coarse ring looks at every cell its vertex stands for (a quarter of the stride apart), or a river narrower
		// than the spacing would show as a row of dashes.
		const reach = stride >> 1, hop = Math.max(1, stride >> 2);
		const sr = this.splatRes, sScale = (sr - 1) / (this.res - 1);
		for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
			const ix = c0x + i * stride, iz = c0z + j * stride, o = j * n + i;
			heights[o] = this.h(ix, iz);
			const sx = Math.max(0, Math.min(sr - 1, Math.round(ix * sScale))), sz = Math.max(0, Math.min(sr - 1, Math.round(iz * sScale)));
			for (let c = 0; c < 8; c++) splat[o * 8 + c] = this.splat[(c * sr + sz) * sr + sx];
			if (this.alpha) { const ar = this.alphaRes, as = (ar - 1) / (this.res - 1); holes[o] = this.alpha[Math.max(0, Math.min(ar - 1, Math.round(iz * as))) * ar + Math.max(0, Math.min(ar - 1, Math.round(ix * as)))]; } else holes[o] = 255;
			if (water) {
				let lv = this.waterLevel(ix, iz);
				for (let dz = -reach; dz <= reach && reach; dz += hop) for (let dx = -reach; dx <= reach; dx += hop) { const v = this.waterLevel(ix + dx, iz + dz); if (v > lv) lv = v; }
				water[o] = lv;
			}
		}
		const header = new Float32Array([c0x * this.step - this.size / 2, c0z * this.step - this.size / 2, this.step * stride, n, this.size, 0, 0, 0]);
		return { header, heights, splat, holes, water };
	}
	biomeAt(x, z) {
		if (!this.biome) return "temperate";
		const names = ["arid", "temperate", "tundra", "arctic", "jungle"], r = this.biomeRes;
		const ix = Math.max(0, Math.min(r - 1, Math.round((x + this.size / 2) / this.size * (r - 1)))), iz = Math.max(0, Math.min(r - 1, Math.round((z + this.size / 2) / this.size * (r - 1))));
		let best = 1, bv = -1;
		for (let c = 0; c < this.biomeChannels; c++) { const v = this.biome[(c * r + iz) * r + ix]; if (v > bv) { bv = v; best = c; } }
		return names[best] || "temperate";
	}
	prefabsNear(x, z, r, limit) {
		const out = [];
		for (const p of this.prefabs) {
			if (!p.pos) continue;
			const dx = p.pos.x - x, dz = p.pos.z - z, d2 = dx * dx + dz * dz;
			if (d2 <= r * r) out.push({ id: p.id, c: p.category, p: [p.pos.x, p.pos.y, p.pos.z], r: p.rot ? [p.rot.x, p.rot.y, p.rot.z] : [0, 0, 0], s: p.scale ? [p.scale.x, p.scale.y, p.scale.z] : [1, 1, 1], d: Math.sqrt(d2) });
		}
		out.sort((a, b) => a.d - b.d);
		return limit ? out.slice(0, limit) : out;
	}
}
