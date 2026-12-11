// Player animation, driven by the animator description in the public Rust+ asset manifest
// (manifest.player.animator and manifest.player.subsystems). Three parts:
//  - decodeClips: the .clips file format (keyframes per bone)
//  - Animator: the state machine (layers, states, blend trees, transitions, hold/mode clip swaps)
//  - Pose: samples the clips the animator asks for and blends them onto the skeleton
const align4 = (n) => (n + 3) & -4;

export function decodeClips(buf) {
	const t = new DataView(buf);
	if (t.getUint32(0, true) !== 1347175250 || t.getUint32(4, true) !== 1) throw new Error("unknown clip file");
	const n = t.getUint32(8, true), head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 12, n)));
	let a = align4(12 + n);
	const clips = head.clips.map((name) => {
		const scale = t.getFloat32(a, true), count = t.getUint32(a + 4, true); a += 8;
		const channels = [];
		for (let c = 0; c < count; c++) {
			const bone = t.getUint16(a, true), kind = t.getUint8(a + 2), keys = t.getUint32(a + 4, true); a += 8;
			const times = new Float32Array(keys);
			for (let i = 0; i < keys; i++) times[i] = t.getUint16(a + 2 * i, true) * scale;
			a = align4(a + 2 * keys);
			const values = new Float32Array(keys * (kind === 0 ? 3 : 4));
			if (kind === 0) { for (let i = 0; i < values.length; i++) values[i] = t.getFloat32(a + 4 * i, true); a += 4 * values.length; }
			else { for (let i = 0; i < values.length; i++) values[i] = t.getInt16(a + 2 * i, true) / 32767; a = align4(a + 2 * values.length); }
			channels.push({ bone, kind, times, values });
		}
		return { name, channels };
	});
	return { bones: head.bones, clips };
}

// Hermite curve through [time, value, inTangent, outTangent] keys.
export function curve(keys, t) {
	if (t <= keys[0][0]) return keys[0][1];
	for (let n = 1; n < keys.length; n++) {
		const [s, a, r] = keys[n];
		if (t < s) {
			const [o, i, , l] = keys[n - 1];
			if (typeof l !== "number" || typeof r !== "number") return i;
			const c = s - o, u = (t - o) / c, h = u * u, d = h * u;
			return (2 * d - 3 * h + 1) * i + (d - 2 * h + u) * c * l + (-2 * d + 3 * h) * a + (d - h) * c * r;
		}
	}
	return keys[keys.length - 1][1];
}

// ---------------- blend trees ----------------
const weightCache = new WeakMap(), orderCache = new WeakMap();
const at1 = (c) => c.at ?? 0;
const signedAngle = (ax, ay, bx, by) => Math.atan2(ax * by - ay * bx, ax * bx + ay * by);
function blend2d(children, x, y, directional, out) {
	const n = children.length, mag = Math.hypot(x, y);
	for (let i = 0; i < n; i++) {
		const [cx, cy] = children[i].at, cm = Math.hypot(cx, cy);
		let w = 1;
		for (let j = 0; j < n && w > 0; j++) {
			if (j === i) continue;
			const [ox, oy] = children[j].at;
			let f, p, g, v;
			if (directional) {
				const om = Math.hypot(ox, oy), mean = (cm + om) / 2;
				if (mean <= 0) continue;
				f = (om - cm) / mean; p = 2 * (cm > 0 && om > 0 ? signedAngle(cx, cy, ox, oy) : 0);
				g = (mag - cm) / mean; v = 2 * (cm > 0 && mag > 0 && om > 0 ? signedAngle(cx, cy, x, y) : 0);
			} else { f = ox - cx; p = oy - cy; g = x - cx; v = y - cy; }
			const len = f * f + p * p;
			if (len > 0) w = Math.min(w, 1 - (g * f + v * p) / len);
		}
		out[i] = Math.max(0, w);
	}
	let total = 0;
	for (let i = 0; i < n; i++) total += out[i];
	if (total > 0) { for (let i = 0; i < n; i++) out[i] /= total; return; }
	let best = 0, bestD = Infinity;
	for (let i = 0; i < n; i++) { const a = children[i].at, d = Math.hypot(a[0] - x, a[1] - y); if (d < bestD) { best = i; bestD = d; } }
	out[best] = 1;
}
function blend1d(tree, value, out) {
	const ch = tree.children;
	let order = orderCache.get(tree);
	if (!order) { order = ch.map((_, i) => i).sort((a, b) => at1(ch[a]) - at1(ch[b])); orderCache.set(tree, order); }
	const first = order[0], last = order[order.length - 1];
	if (value <= at1(ch[first])) { out[first] = 1; return; }
	if (value >= at1(ch[last])) { out[last] = 1; return; }
	for (let k = 1; k < order.length; k++) {
		const hi = order[k], lo = order[k - 1], a = at1(ch[hi]), b = at1(ch[lo]);
		if (value <= a) { const f = a > b ? (value - b) / (a - b) : 1; out[lo] = 1 - f; out[hi] = f; return; }
	}
}
function treeWeights(tree, params, out) {
	const ch = tree.children;
	out.length = ch.length; out.fill(0);
	if (!ch.length) return out;
	const P = (i) => params[i ?? -1] ?? 0;
	if (tree.tree === "1d") blend1d(tree, P(tree.param), out);
	else if (tree.tree === "direct") {
		let total = 0;
		for (let i = 0; i < ch.length; i++) { out[i] = Math.max(0, P(ch[i].param)); total += out[i]; }
		if (tree.normalize && total > 0) for (let i = 0; i < out.length; i++) out[i] /= total;
	}
	else blend2d(ch, P(tree.param), P(tree.paramY), tree.tree !== "cartesian2d", out);
	return out;
}

// ---------------- state machine ----------------
export class Animator {
	constructor(data) {
		this.data = data;
		this.params = Float32Array.from(data.params, (p) => p.default ?? 0);
		this.remap = Int32Array.from(data.clips, (_, i) => i);
		this.mode = null; this.hold = null;
		this.leaves = []; this.leafCount = 0; this.paramContributions = [];
		this.clipParams = data.clips.map((c) => c.params ? Object.entries(c.params).flatMap(([name, value]) => { const index = this.paramIndex(name); return index >= 0 ? [{ index, value }] : []; }) : null);
		this.animatesParams = this.clipParams.some((c) => c !== null);
		this.paramTotals = new Float32Array(data.params.length);
		this.paramWeights = new Float32Array(data.params.length);
		this.layers = data.layers.map((d) => {
			const L = { data: d, weight: d.weight, fadeTo: null, fadeRate: 0, current: { state: 0, time: 0, previous: 0 }, next: null, elapsed: 0, duration: 0 };
			L.current = this.enter(this.resolve(L, d.entry ?? 0), 0);
			return L;
		});
	}
	get layerCount() { return this.layers.length; }
	layerWeight(i) { return this.layers[i].weight; }
	layerIndex(name) { return this.layers.findIndex((l) => l.data.name === name); }
	stateName(i) { const L = this.layers[i]; return L ? L.data.states[L.current.state]?.name : undefined; }
	crossFade(layer, stateName, seconds) {
		const L = this.layers[layer], s = L ? L.data.states.findIndex((x) => x.name === stateName) : -1;
		if (!L || s < 0) return false;
		L.next = this.enter(s, 0); L.elapsed = 0; L.duration = Math.max(seconds, 0.001);
		return true;
	}
	fadeLayer(layer, to, seconds) { const L = this.layers[layer]; if (L) { L.fadeTo = to; L.fadeRate = Math.abs(to - L.weight) / Math.max(seconds, 0.001); } }
	paramIndex(name) { return this.data.params.findIndex((p) => p.name === name); }
	setParam(i, v) { if (i >= 0 && i < this.params.length) this.params[i] = v; }
	modeData(name) { return name ? this.data.modes?.[name] : undefined; }
	// A mode (sleeping, wounded) swaps clips, sets layer weights and jumps layers to a state.
	setMode(mode) {
		if (mode === this.mode) return;
		this.mode = mode; this.remapClips();
		for (const L of this.layers) { L.weight = L.data.weight; L.fadeTo = null; }
		const m = this.modeData(mode);
		for (const [name, w] of Object.entries({ ...this.modeData(this.hold)?.weights, ...m?.weights })) { const L = this.layers.find((l) => l.data.name === name); if (L) L.weight = w; }
		for (const [name, state] of Object.entries(m?.play ?? {})) {
			const L = this.layers.find((l) => l.data.name === name), s = L ? L.data.states.findIndex((x) => x.name === state) : -1;
			if (L && s >= 0) { L.current = this.enter(s, 0); L.next = null; }
		}
	}
	// A hold (what is in the hands) swaps the arm clips and switches the Hands layer on.
	setHold(hold) {
		if (hold === this.hold) return;
		this.hold = hold; this.remapClips();
		const modeWeights = this.modeData(this.mode)?.weights ?? {};
		for (const [name, w] of Object.entries(this.modeData(hold)?.weights ?? {})) {
			const L = this.layers.find((l) => l.data.name === name);
			if (L && modeWeights[name] === undefined) { L.weight = w; L.fadeTo = null; }
		}
	}
	remapClips() {
		this.remap.forEach((_, i) => { this.remap[i] = i; });
		for (const [from, to] of [...(this.modeData(this.hold)?.clips ?? []), ...(this.modeData(this.mode)?.clips ?? [])]) this.remap[from] = to;
	}
	step(dt) {
		for (const L of this.layers) {
			if (L.fadeTo !== null) {
				const d = L.fadeRate * dt;
				L.weight = Math.abs(L.fadeTo - L.weight) <= d ? L.fadeTo : L.weight + Math.sign(L.fadeTo - L.weight) * d;
				if (L.weight === L.fadeTo) L.fadeTo = null;
			}
			this.advance(L, L.current, dt);
			if (L.next) { this.advance(L, L.next, dt); L.elapsed += dt; if (L.elapsed >= L.duration) { L.current = L.next; L.next = null; } }
			if (!L.next) this.transition(L);
		}
		this.applyAnimatedParams();
	}
	applyAnimatedParams() {
		if (!this.animatesParams) return;
		const tot = this.paramTotals, wts = this.paramWeights;
		tot.fill(0); wts.fill(0);
		const list = this.paramContributions, n = this.contributions(0, list);
		for (let i = 0; i < n; i++) { const cp = this.clipParams[list[i].clip]; if (cp) for (const { index, value } of cp) { tot[index] += value * list[i].weight; wts[index] += list[i].weight; } }
		for (let i = 0; i < tot.length; i++) if (wts[i] > 0) this.params[i] = tot[i] + this.params[i] * Math.max(0, 1 - wts[i]);
	}
	// What a layer is playing right now: [{clip, time (seconds), weight}], cross-fade included.
	contributions(layer, out) {
		const L = this.layers[layer], f = L.next ? Math.min(1, L.elapsed / Math.max(L.duration, 1e-6)) : 0;
		let n = this.contribute(L, L.current, 1 - f, out, 0);
		if (L.next) n = this.contribute(L, L.next, f, out, n);
		return n;
	}
	contribute(L, run, weight, out, n) {
		if (weight <= 0) return n;
		const state = L.data.states[run.state], count = this.leavesOf(state.motion);
		for (let i = 0; i < count; i++) {
			const leaf = this.leaves[i], clip = this.remap[leaf.clip], info = this.data.clips[clip];
			if (!info) continue;
			let c = run.time + (state.cycle ?? 0) + leaf.cycle;
			c = info.loop ? c - Math.floor(c) : Math.min(1, Math.max(0, c));
			if (leaf.speed < 0) c = 1 - c;
			const o = (out[n++] ??= { clip: 0, time: 0, weight: 0 });
			o.clip = clip; o.time = c * info.length; o.weight = weight * leaf.weight;
		}
		return n;
	}
	enter(state, time) { return { state, time, previous: time - 1e-6 }; }
	advance(L, run, dt) {
		const s = L.data.states[run.state];
		run.previous = run.time;
		if (s.timeParam !== undefined) { run.time = this.params[s.timeParam]; return; }
		const speed = (s.speed ?? 1) * (s.speedParam !== undefined ? this.params[s.speedParam] : 1);
		run.time += (dt * speed) / this.lengthOf(s.motion);
	}
	transition(L) {
		const run = L.current, state = L.data.states[run.state];
		for (const t of L.data.any ?? []) if (this.passes(t, run)) { const to = this.resolve(L, t.to); if (to !== run.state || t.self) { this.start(L, t, to); return; } }
		for (const t of state.transitions ?? []) if (this.passes(t, run)) { this.start(L, t, this.resolve(L, t.to)); return; }
	}
	passes(t, run) {
		if (t.exit === undefined && !t.when?.length) return false;
		if (t.exit !== undefined) {
			const a = run.previous, b = run.time, x = t.exit;
			if (!(x >= 1 ? a < x && b >= x : Math.floor(b - x) > Math.floor(a - x))) return false;
		}
		return this.conditionsPass(t.when);
	}
	start(L, t, to) {
		this.consume(t.when);
		const from = L.data.states[L.current.state], seconds = t.fixed ? t.duration : t.duration * this.lengthOf(from.motion), run = this.enter(to, t.offset ?? 0);
		if (!(seconds > 0)) { L.current = run; L.next = null; return; }
		L.next = run; L.elapsed = 0; L.duration = seconds;
	}
	resolve(L, to) {
		for (let i = 0; to < 0 && i < 16; i++) {
			const sel = L.data.selectors?.[-to - 1], opt = sel?.options.find((o) => this.conditionsPass(o.when));
			if (opt) this.consume(opt.when);
			to = opt ? opt.to : (sel?.default ?? 0);
		}
		return Math.max(0, to);
	}
	conditionsPass(when) { if (!when) return true; for (const c of when) if (!this.conditionPasses(c[0], c[1], c[2])) return false; return true; }
	conditionPasses(param, op, value) {
		if (param < 0) return false;
		const v = this.params[param];
		switch (op) { case 1: return v !== 0; case 2: return v === 0; case 3: return v > value; case 4: return v < value; case 6: return v === value; case 7: return v !== value; default: return false; }
	}
	consume(when) { for (const [p] of when ?? []) if (p >= 0 && this.data.params[p].type === "trigger") this.params[p] = 0; }
	lengthOf(motion) {
		let total = 0, weight = 0;
		const n = this.leavesOf(motion);
		for (let i = 0; i < n; i++) { const leaf = this.leaves[i], info = this.data.clips[this.remap[leaf.clip]]; if (info && info.length > 0) { total += (leaf.weight * info.length) / Math.max(Math.abs(leaf.speed), 0.001); weight += leaf.weight; } }
		return weight > 0 && total > 0 ? total / weight : 1;
	}
	leavesOf(motion) { this.leafCount = 0; this.collect(motion, 1, 1, 0); return this.leafCount; }
	collect(motion, weight, speed, cycle) {
		if (motion === null || motion === undefined || weight <= 1e-4) return;
		if (typeof motion === "number") { const leaf = (this.leaves[this.leafCount++] ??= { clip: 0, weight: 0, speed: 0, cycle: 0 }); leaf.clip = motion; leaf.weight = weight; leaf.speed = speed; leaf.cycle = cycle; return; }
		let w = weightCache.get(motion);
		if (!w) { w = new Array(motion.children.length); weightCache.set(motion, w); }
		treeWeights(motion, this.params, w);
		for (let i = 0; i < motion.children.length; i++) { const c = motion.children[i]; this.collect(c.motion, weight * w[i], speed * (c.speed ?? 1), cycle + (c.cycle ?? 0)); }
	}
}

function eulerYXZ(q) { // [x, y, z, w] -> degrees about x, y, z (the order Unity uses)
	const [x, y, z, w] = q, m23 = 2 * (y * z - w * x), ex = Math.asin(-Math.max(-1, Math.min(1, m23)));
	let ey, ez;
	if (Math.abs(m23) < 0.9999999) { ey = Math.atan2(2 * (x * z + w * y), 1 - 2 * (x * x + y * y)); ez = Math.atan2(2 * (x * y + w * z), 1 - 2 * (x * x + z * z)); }
	else { ey = Math.atan2(-2 * (x * z - w * y), 1 - 2 * (y * y + z * z)); ez = 0; }
	return [ex * 180 / Math.PI, ey * 180 / Math.PI, ez * 180 / Math.PI];
}
// A parameter read from the entity itself: one of its reported numbers, or the angle of one of its joints.
function driveSource(d, inputs) {
	let n;
	if (d.value !== undefined) { n = (inputs.values && inputs.values[d.value]) ?? 0; if (d.bit !== undefined) n = (n >> d.bit) & 1; }
	else { const q = inputs.pivots && inputs.pivots[d.pivot]; if (!q) n = 0; else { const e = eulerYXZ(q); n = d.axis === 1 ? e[1] : d.axis === 2 ? e[2] : e[0]; if (d.world) n += inputs.yaw || 0; } }
	if (d.range) { const [lo, hi] = d.range; n = hi === lo ? 0 : Math.min(1, Math.max(0, (n - lo) / (hi - lo))); }
	n = n * (d.scale ?? 1) + (d.offset ?? 0);
	if (d.wrap) n = ((n % d.wrap) + d.wrap) % d.wrap;
	if (d.curve && d.curve.length > 0) { const t = Math.min(1, Math.max(0, n)) * (d.curve.length - 1), i = Math.min(Math.floor(t), d.curve.length - 2); n = i < 0 ? d.curve[0] : d.curve[i] + (d.curve[i + 1] - d.curve[i]) * (t - i); }
	return n;
}
// Feeds the animator's parameters from what the game reports about the player.
// inputs: { speed, forward, right, waterLevel, mountPose, flags, modelFlags, event, eventCount }
export function drive(animator, list, inputs, dt, memory) {
	const fresh = memory !== undefined && memory !== null && memory.eventCount !== inputs.eventCount;
	for (const d of list) {
		const p = typeof d.param === "number" ? d.param : animator.paramIndex(d.param);
		if (p < 0) continue;
		if (d.event !== undefined) { if (fresh && inputs.event === d.event + 1) animator.setParam(p, 1); continue; }
		let v;
		if (d.input) v = (inputs[d.input] ?? 0) * (d.scale ?? 1);
		else if (d.value !== undefined || d.pivot !== undefined) v = driveSource(d, inputs);
		else {
			const on = !((inputs.flags & (d.flag ?? 0)) !== (d.flag ?? 0) || (inputs.modelFlags & (d.modelFlag ?? 0)) !== (d.modelFlag ?? 0) || (d.mountPose !== undefined && inputs.mountPose !== d.mountPose) || (d.notMountPose !== undefined && inputs.mountPose === d.notMountPose));
			v = on !== (d.invert ?? false) ? 1 : 0;
		}
		const cur = animator.params[p];
		animator.setParam(p, d.damp && dt > 0 ? cur + (v - cur) * (1 - Math.exp((-3 * dt) / d.damp)) : v);
	}
	if (memory) memory.eventCount = inputs.eventCount;
}

// ---------------- pose ----------------
function normalize4(a, o) { const n = Math.hypot(a[o], a[o + 1], a[o + 2], a[o + 3]); if (n > 0) { a[o] /= n; a[o + 1] /= n; a[o + 2] /= n; a[o + 3] /= n; } else a[o + 3] = 1; }
function sampleChannel(ch, t, out) {
	const { times, values } = ch, w = ch.kind === 0 ? 3 : 4, last = times.length - 1;
	if (last <= 0 || t <= times[0]) { for (let i = 0; i < w; i++) out[i] = values[i]; return; }
	if (t >= times[last]) { for (let i = 0; i < w; i++) out[i] = values[last * w + i]; return; }
	let lo = 0, hi = last;
	while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (times[mid] <= t) lo = mid; else hi = mid; }
	const f = (t - times[lo]) / (times[hi] - times[lo]), a = lo * w, b = hi * w;
	for (let i = 0; i < w; i++) out[i] = values[a + i] + (values[b + i] - values[a + i]) * f;
	if (w === 4) normalize4(out, 0);
}
const bindCache = new WeakMap();

export class Pose {
	// bones: Object3D[] of the skeleton, paths: their names from the root ("pelvis/spine1/..."), key: which skeleton this is
	constructor(bones, paths, key, animator, shared) {
		this.bones = bones; this.paths = paths; this.key = key; this.animator = animator;
		const n = (this.count = bones.length);
		if (shared) { this.restPosition = shared.restPosition; this.restRotation = shared.restRotation; }
		else {
			this.restPosition = new Float32Array(3 * n); this.restRotation = new Float32Array(4 * n);
			bones.forEach((b, i) => { b.position.toArray(this.restPosition, 3 * i); b.quaternion.toArray(this.restRotation, 4 * i); });
		}
		this.layerPosition = new Float32Array(3 * n); this.layerRotation = new Float32Array(4 * n);
		this.positionWeight = new Float32Array(n); this.rotationWeight = new Float32Array(n);
		this.outPosition = new Float32Array(3 * n); this.outRotation = new Float32Array(4 * n);
		this.lastPosition = new Float32Array(3 * n); this.lastRotation = new Float32Array(4 * n);
		this.posed = false; this.clipsMissing = false;
		this.sample = new Float32Array(4); this.list = [];
		this.masks = animator.data.layers.map((l) => this.maskOf(l.mask ?? null));
		const perFile = new Map();
		this.clipSlots = Int32Array.from(animator.data.clips, (c) => { const k = perFile.get(c.file) ?? 0; perFile.set(c.file, k + 1); return k; });
	}
	withAnimator(animator) { return new Pose(this.bones, this.paths, this.key, animator, this); }
	maskOf(paths) {
		if (!paths) return null;
		const index = new Map(this.paths.map((p, i) => [p, i])), mask = new Uint8Array(this.count);
		for (const p of paths) { const i = index.get(p); if (i !== undefined) mask[i] = 1; }
		return mask;
	}
	// getFile(fileIndex) -> decoded clip file, or null while it is still downloading
	evaluate(getFile) {
		const A = this.animator;
		this.clipsMissing = false; this.outPosition.set(this.restPosition); this.outRotation.set(this.restRotation);
		for (let i = 0; i < A.layerCount; i++) {
			const w = i === 0 ? 1 : A.layerWeight(i);
			if (w <= 0 || A.data.layers[i].blending === "additive") continue;
			this.evaluateLayer(i, getFile); this.combine(this.masks[i], w, this.layerPosition, this.layerRotation);
		}
		if (this.clipsMissing) { this.outPosition.set(this.lastPosition); this.outRotation.set(this.lastRotation); return this.posed; }
		this.lastPosition.set(this.outPosition); this.lastRotation.set(this.outRotation); this.posed = true;
		return true;
	}
	overlay(other, mask, weight) { if (weight > 0) this.combine(mask, Math.min(1, weight), other.outPosition, other.outRotation); }
	write() { for (let i = 0; i < this.count; i++) { const b = this.bones[i]; b.position.fromArray(this.outPosition, 3 * i); b.quaternion.fromArray(this.outRotation, 4 * i); } }
	evaluateLayer(layer, getFile) {
		const P = this.layerPosition, R = this.layerRotation;
		P.fill(0); R.fill(0); this.positionWeight.fill(0); this.rotationWeight.fill(0);
		const list = this.list, n = this.animator.contributions(layer, list);
		for (let k = 0; k < n; k++) {
			const { clip, time, weight } = list[k], file = getFile(this.animator.data.clips[clip].file);
			if (!file) { this.clipsMissing = true; continue; }
			const c = file.clips[this.clipSlots[clip]];
			if (!c) continue;
			const map = this.bind(file);
			for (const ch of c.channels) {
				const b = map[ch.bone];
				if (b < 0) continue;
				sampleChannel(ch, time, this.sample);
				if (ch.kind === 0) { for (let i = 0; i < 3; i++) P[3 * b + i] += this.sample[i] * weight; this.positionWeight[b] += weight; }
				else { this.accumulateRotation(R, b, this.sample, weight); this.rotationWeight[b] += weight; }
			}
		}
		for (let b = 0; b < this.count; b++) {
			const rest = Math.max(0, 1 - this.positionWeight[b]), total = this.positionWeight[b] + rest;
			for (let i = 0; i < 3; i++) P[3 * b + i] = (P[3 * b + i] + this.restPosition[3 * b + i] * rest) / total;
			const restR = Math.max(0, 1 - this.rotationWeight[b]);
			if (restR > 0) { const q = this.restRotation, s = this.sample; s[0] = q[4 * b]; s[1] = q[4 * b + 1]; s[2] = q[4 * b + 2]; s[3] = q[4 * b + 3]; this.accumulateRotation(R, b, s, restR); }
			normalize4(R, 4 * b);
		}
	}
	accumulateRotation(R, b, q, weight) {
		const o = 4 * b, ref = R[o] || R[o + 1] || R[o + 2] || R[o + 3] ? R : this.restRotation;
		const w = ref[o] * q[0] + ref[o + 1] * q[1] + ref[o + 2] * q[2] + ref[o + 3] * q[3] < 0 ? -weight : weight;
		for (let i = 0; i < 4; i++) R[o + i] += q[i] * w;
	}
	combine(mask, weight, P, R) {
		for (let b = 0; b < this.count; b++) {
			if (mask && !mask[b]) continue;
			for (let i = 0; i < 3; i++) { const o = 3 * b + i; this.outPosition[o] += (P[o] - this.outPosition[o]) * weight; }
			const o = 4 * b, O = this.outRotation;
			const sign = O[o] * R[o] + O[o + 1] * R[o + 1] + O[o + 2] * R[o + 2] + O[o + 3] * R[o + 3] < 0 ? -1 : 1;
			for (let i = 0; i < 4; i++) O[o + i] += (R[o + i] * sign - O[o + i]) * weight;
			normalize4(O, o);
		}
	}
	bind(file) {
		let perKey = bindCache.get(file);
		if (!perKey) { perKey = new Map(); bindCache.set(file, perKey); }
		let map = perKey.get(this.key);
		if (!map) { const index = new Map(this.paths.map((p, i) => [p, i])); map = Int32Array.from(file.bones, (p) => index.get(p) ?? -1); perKey.set(this.key, map); }
		return map;
	}
}
