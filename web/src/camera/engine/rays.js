// LiDAR: the camera's own ray picture, laid over the 3D view at a chosen strength, and players too far away for the
// entity list but hit by rays (material 7), shown as stand-ins ("ghosts").
import * as THREE from "three";

const DEG = Math.PI / 180;

// ---------------- ray decoder ----------------
// Rust+ camera ray decoder for camera protocol v2 (server Dec 2026), mirroring
// CompanionServer.Cameras.RaycastOutputRangeCodeJob / RaycastSamplePositionsJob.
const SKY = 67043328; // distance 1023, alignment 0, material 0
const PROB_COUNT = 7593;
const PhaseX = [0, 2, 2, 0, 1, 3, 1, 3, 1, 3, 0, 2, 1, 3, 0, 2, 0, 1, 2, 3];
const PhaseY = [0, 2, 0, 2, 1, 1, 3, 3, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 4, 4];
const tilesX = (w) => ((w + 3) / 4) | 0;
const tilesPerPhase = (w, h) => tilesX(w) * (((h + 4) / 5) | 0);

export function samplePositions(w, h) {
	const tx = tilesX(w), tpp = tilesPerPhase(w, h);
	const pos = new Int16Array(tpp * 20 * 2);
	let k = 0;
	for (let i = 0; i < 20; i++)
		for (let j = 0; j < tpp; j++) {
			const x = (j % tx) * 4 + PhaseX[i], y = ((j / tx) | 0) * 5 + PhaseY[i];
			const ok = x < w && y < h;
			pos[k++] = ok ? x : -1; pos[k++] = ok ? y : -1;
		}
	return pos;
}
const Distance = (r) => (r >> 16) & 0x3ff;
const Alignment = (r) => (r >> 8) & 0x3f;
const Material = (r) => r & 0xff;
function Class(r) { if (r === SKY) return 8; const m = Material(r); return m >= 8 ? 9 : m; }
function Activity(d) { return d <= 2 ? d : d <= 4 ? 3 : d <= 8 ? 4 : d <= 16 ? 5 : d <= 64 ? 6 : 7; }

class Decoder {
	constructor(data, start) {
		this.d = data; this.p = start; this.range = 0xffffffff; this.code = 0;
		this.probs = new Uint16Array(PROB_COUNT).fill(2048);
		for (let i = 0; i < 5; i++) this.code = ((this.code * 256) + this.next()) % 4294967296;
	}
	next() { return this.p < this.d.length ? this.d[this.p++] : 0; }
	norm() {
		while (this.range < 16777216) {
			this.range = (this.range * 256) % 4294967296;
			this.code = ((this.code * 256) + this.next()) % 4294967296;
		}
	}
	bit(ctx) {
		const p = this.probs[ctx];
		const bound = Math.floor(this.range / 4096) * p;
		let b;
		if (this.code < bound) { this.range = bound; this.probs[ctx] = p + ((4096 - p) >> 4); b = 0; }
		else { this.code -= bound; this.range -= bound; this.probs[ctx] = p - (p >> 4); b = 1; }
		this.norm();
		return b;
	}
	direct(bits) {
		let v = 0;
		for (let i = 0; i < bits; i++) {
			this.range = Math.floor(this.range / 2);
			let b = 0;
			if (this.code >= this.range) { this.code -= this.range; b = 1; }
			v = (v << 1) | b;
			this.norm();
		}
		return v;
	}
	tree(ctx, bits) {
		let n = 1;
		for (let i = 0; i < bits; i++) n = (n << 1) | this.bit(ctx + n);
		return n - (1 << bits);
	}
	gamma(ctx) {
		let n2 = 0;
		while (this.bit(ctx + Math.min(n2, 15))) n2++;
		const c3 = ctx + 16 + Math.min(n2, 15) * 4;
		let n4 = 1;
		for (let k = 0; k < n2; k++) {
			let b;
			if (k === 0) b = this.bit(c3);
			else if (k === 1) b = this.bit(c3 + 1 + (n4 & 1));
			else b = this.direct(1);
			n4 = (n4 << 1) | b;
		}
		return n4 - 1;
	}
}

// Returns Int32Array of packed rays (distance<<16 | alignment<<8 | material).
export function decodeRayOutputs(data, sampleCount, sampleOffset, w, h) {
	const out = new Int32Array(sampleCount);
	if (data[0] === 1) { // stored mode
		for (let k = 0; k < sampleCount; k++) {
			const a = data[1 + k * 3], b = data[2 + k * 3], c = data[3 + k * 3];
			out[k] = ((((a << 2) | (b >> 6)) & 0x3ff) << 16) | ((b & 63) << 8) | c;
		}
		return out;
	}
	const tx = tilesX(w), tpp = tilesPerPhase(w, h), cycle = tpp * 20;
	const dec = new Decoder(data, 0);
	for (let j = 0; j < sampleCount; j++) {
		let n2 = sampleOffset + j; if (n2 >= cycle) n2 -= cycle;
		const n3 = n2 % tpp, n4 = n3 % tx;
		const L = (j >= 1 && n4 > 0) ? j - 1 : -1;
		const U = (j >= tx && n3 >= tx) ? j - tx : -1;
		const UL = (U >= 0 && n4 > 0) ? U - 1 : -1;
		const n8 = L >= 0 ? 2 : 3;
		const cL = L >= 0 ? Class(out[L]) : 10, cU = U >= 0 ? Class(out[U]) : 10;
		const n12 = cL * 11 + cU;
		if (L >= 0) {
			const eq = (U >= 0 && out[L] === out[U]) ? 1 : 0;
			if (dec.bit(n12 * 2 + eq)) { out[j] = out[L]; continue; }
			if (U >= 0 && eq === 0) {
				if (dec.bit(242 + n12)) { out[j] = out[U]; continue; }
			}
		}
		const cls = dec.tree(363 + n12 * 16, 4);
		if (cls === 9) {
			const d = dec.direct(10), a = dec.direct(6), m = dec.direct(8);
			out[j] = (d << 16) | (a << 8) | m; continue;
		}
		if (cls === 8) { out[j] = SKY; continue; }
		const f2 = L >= 0 && cL === cls, f3 = U >= 0 && cU === cls;
		const f4 = UL >= 0 && Class(out[UL]) === cls;
		let pred, act;
		if (f2 && f3) {
			const dL = Distance(out[L]), dU = Distance(out[U]);
			if (f4) {
				const dUL = Distance(out[UL]), mx = Math.max(dL, dU), mn = Math.min(dL, dU);
				pred = dUL >= mx ? mn : dUL <= mn ? mx : dL + dU - dUL;
			} else pred = (dL + dU) >> 1;
			act = Activity(Math.abs(dL - dU));
		} else if (f2) { pred = Distance(out[L]); act = n8 === 3 ? 7 : Math.min(7, 1 + n8); }
		else if (f3) { pred = Distance(out[U]); act = Math.min(7, 1 + n8); }
		else { pred = -1; act = 0; }
		let dist;
		if (pred >= 0) {
			if (dec.bit(2299 + (cls * 8 + act) * 4 + n8)) {
				const neg = dec.bit(2619 + cls * 8 + act);
				const mag = dec.gamma(2699 + (act * 4 + n8) * 80) + 1;
				dist = neg ? pred - mag : pred + mag;
			} else dist = pred;
		} else dist = dec.gamma(5259 + cls * 80);
		let align;
		if (f2 || f3) {
			const pa = (f2 && f3) ? ((Alignment(out[L]) + Alignment(out[U]) + 1) >> 1) : Alignment(out[f2 ? L : U]);
			if (dec.bit(6059 + cls * 2 + (dist === pred ? 1 : 0))) {
				const neg = dec.bit(6079 + cls);
				const mag = dec.gamma(6089 + cls * 80) + 1;
				align = neg ? pa - mag : pa + mag;
			} else align = pa;
		} else align = dec.tree(6889 + cls * 64, 6);
		out[j] = ((dist & 0x3ff) << 16) | ((align & 63) << 8) | cls;
	}
	return out;
}

// Calls onSample(pixelIndex, distance0..1, alignment0..1, material) per ray.
export function decodeRays(rayData, sampleOffset, width, height, positions, onSample, sampleCount) {
	const n = sampleCount || 3000;
	const out = decodeRayOutputs(rayData, n, sampleOffset, width, height);
	const cycle = positions.length / 2;
	let count = 0;
	for (let j = 0; j < n; j++) {
		const s = (sampleOffset + j) % cycle;
		const x = positions[2 * s], y = positions[2 * s + 1];
		if (x < 0) continue;
		count++;
		const r = out[j];
		if (onSample) onSample(y * width + x, Distance(r) / 1023, Alignment(r) / 63, Material(r));
	}
	return count;
}

// ---------------- overlay and far players ----------------
const RAYCOL = [[0.5, 0.5, 0.5], [0.8, 0.7, 0.7], [0.3, 0.7, 1], [0.6, 0.6, 0.6], [0.7, 0.7, 0.7], [0.8, 0.6, 0.4], [1, 0.4, 0.4], [1, 0.1, 0.1]];

export function createRays(ctx) {
	const canvas = ctx.opts.raysCanvas || null, rctx = canvas ? canvas.getContext("2d") : null;
	let W = 320, H = 180, raypos = null, img = null, rayDirty = false, rayMat = null, rayDist = null, farPlane = 250, lidar = 0;
	const ghosts = []; // { mesh, pos }
	const ghostMat = new THREE.MeshStandardMaterial({ color: 0xff5a2e, emissive: 0x7a1c00, roughness: 0.7 });
	function setup(info) {
		const w = info.width, h = info.height;
		if (info.farPlane) farPlane = info.farPlane;
		if (!w || !h) return;
		rayMat = new Uint8Array(w * h); rayDist = new Float32Array(w * h); W = w; H = h; raypos = samplePositions(w, h);
		if (canvas) { canvas.width = w; canvas.height = h; img = rctx.createImageData(w, h); for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255; }
	}
	function setLidar(v) { lidar = v; if (canvas) canvas.style.opacity = String(v / 100); }
	function applyRays(m) { // { n, o, d: base64 or bytes }
		if (!raypos) return;
		let d = m.d;
		if (!(d instanceof Uint8Array)) { const bin = atob(d); d = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) d[i] = bin.charCodeAt(i); }
		decodeRays(d, m.o, W, H, raypos, (idx, dist, align, mat) => {
			rayMat[idx] = mat; rayDist[idx] = dist;
			if (!img) return;
			let c;
			if (dist === 1 && align === 0 && mat === 0) c = [208, 230, 252];
			else { const k = RAYCOL[mat] || RAYCOL[0]; c = [align * k[0] * 255, align * k[1] * 255, align * k[2] * 255]; }
			const x = idx % W, y = H - 1 - Math.floor(idx / W), o = (y * W + x) * 4;
			img.data[o] = c[0]; img.data[o + 1] = c[1]; img.data[o + 2] = c[2];
		}, m.n);
		rayDirty = lidar > 0;
	}
	function draw() { if (rayDirty && img) { rctx.putImageData(img, 0, 0); rayDirty = false; } }
	function clearSeen() { if (rayMat) rayMat.fill(0); } // the real camera moved: old hits no longer say where anything is
	function trackFarPlayers() {
		const found = [], real = ctx.pose.real;
		if (rayMat && real.ok && ctx.status === "subscribed") {
			const wh = 2 * Math.tan(real.fov * DEG / 2), asp = W / H, dir = new THREE.Vector3();
			for (let i = 0; i < rayMat.length; i++) {
				if (rayMat[i] !== 7) continue;
				const x = i % W, y = Math.floor(i / W), d = rayDist[i] * farPlane;
				dir.set(((x + 0.5 - W / 2) / W) * wh * asp, ((y + 0.5 - H / 2) / H) * wh, -1).normalize().applyQuaternion(real.quat);
				const px = real.pos.x + dir.x * d, py = real.pos.y + dir.y * d, pz = real.pos.z + dir.z * d;
				let c = found.find((f) => Math.hypot(f.x / f.n - px, f.z / f.n - pz) < 1.4 && Math.abs(f.y / f.n - py) < 2.4);
				if (!c) { c = { x: 0, y: 0, z: 0, n: 0, low: Infinity }; found.push(c); }
				c.x += px; c.y += py; c.z += pz; c.n++; if (py < c.low) c.low = py;
			}
		}
		// anything the entity list already shows as a player is not a ghost
		const known = [...ctx.entities.items.values()].filter((it) => it.player).map((it) => it.group.position);
		const spots = found.map((c) => new THREE.Vector3(c.x / c.n, c.low, c.z / c.n)).filter((p) => !known.some((k) => Math.hypot(k.x - p.x, k.z - p.z) < 2.5));
		while (ghosts.length > spots.length) { ctx.scene.remove(ghosts.pop().mesh); ctx.invalidate(); }
		spots.forEach((p, i) => {
			if (!ghosts[i]) { const mesh = new THREE.Mesh(ctx.entities.capsule, ghostMat); mesh.castShadow = true; ctx.scene.add(mesh); ghosts[i] = { mesh, pos: new THREE.Vector3(1e9, 0, 0) }; }
			if (ghosts[i].pos.distanceTo(p) > 0.15) { ghosts[i].pos.copy(p); ghosts[i].mesh.position.copy(p); ctx.invalidate(); }
		});
		ctx.stats.ghosts = ghosts.length;
	}
	return { setup, setLidar, applyRays, draw, clearSeen, trackFarPlayers, ghosts, lidar: () => lidar, dispose() { ghostMat.dispose(); } };
}
