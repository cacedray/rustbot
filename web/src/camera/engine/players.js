// Players: skeleton + body + clothing from the asset store, animated by the game's own animator data.
import * as THREE from "three";
import { Animator, Pose, drive, decodeClips, curve } from "./animator.js";

export const nameOf = (o) => (o.userData && o.userData.name) || o.name;
export function indexRig(scene) {
	const hasMesh = (o) => { let m = false; o.traverse((x) => { m = m || !!x.isMesh; }); return m; };
	const root = scene.children.find((c) => !hasMesh(c)) || scene, byName = new Map(), bones = [], paths = [];
	const walk = (o, path) => { for (const c of o.children) { const n = nameOf(c), p = path ? path + "/" + n : n; bones.push(c); paths.push(p); if (!byName.has(n)) byName.set(n, c); walk(c, p); } };
	walk(root, "");
	return { root, byName, bones, paths };
}
function hiddenParts(random, parts) { // clothing with random variants: show one of each group, hide the rest
	if (!random) return null;
	const pick = (parts >>> 31) !== 0, shown = new Map();
	random.forEach((group, gi) => { const r = pick && gi < 7 ? (parts >>> (4 * gi)) & 15 : 0; group.forEach((names) => names.forEach((n) => shown.set(n, false))); (group[r] || []).forEach((n) => shown.set(n, true)); });
	const hide = new Set([...shown].filter(([, s]) => !s).map(([n]) => n));
	return hide.size ? hide : null;
}
export const normPl = (pl) => ({ pose: 0, wearing: [], bodyParts: [], skinSet: 0, wearingParts: [], mountPose: 0, waterLevel: 0, lookPitch: 0, gesture: 0, held: null, heldAction: 0, heldActionCount: 0, carried: [], ...pl, modelFlags: pl.modelFlags ?? pl.flags ?? 0 });
const SPINE = ["spine1", "spine2", "spine3", "spine4"], SPINE_LOW = [0.1, 0.2, 0.4, 1], SPINE_HIGH = [0.5, 0.6, 0.8, 1];
const ACTION_TRIGGER = new Map([[0, "attack"], [1, "attack_alt"], [3, "reload"], [10, "throw"]]), ACTION_SUB = new Map([[0, "Attack"], [10, "Throw"]]);
export const FORWARD = new THREE.Vector3(0, 0, -1), RIGHT = new THREE.Vector3(1, 0, 0);
const _q1 = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _v1 = new THREE.Vector3();

// One dressed player. The body animator picks walk / run / crouch / swim from the movement, a "hold" swaps the arm
// clips for what is in the hands, and small per-item animators (torch, melee, shield) are laid over the arms.
// clipSource(animatorData) -> (fileIndex) -> decoded clips or null while downloading.
class Figure {
	constructor(P, rig, pl, clipSource) {
		this.P = P; this.rig = rig; this.state = pl; this.clipSource = clipSource;
		this.group = new THREE.Group(); this.group.add(rig.root);
		this.animator = new Animator(P.animator); this.clips = clipSource(P.animator);
		this.pose = new Pose(rig.bones, rig.paths, P.rig, this.animator);
		this.spine = SPINE.map((n) => rig.byName.get(n)).filter(Boolean); this.spineWorld = SPINE.map(() => new THREE.Quaternion());
		this.lookPitch = 0; this.spineWeight = 0;
		this.gesture = 0; this.gestureLayer = -1; this.gestureEnds = 0; this.hidesHeld = false;
		this.hold = undefined; this.subsystems = []; this.subsystemsFor = null; this.heldFlags = 0;
		this.settled = false; this.memory = null; this.posed = false;
	}
	bone(name) { return this.rig.byName.get(name) || null; }
	trigger(name) { this.animator.setParam(this.animator.paramIndex(name), 1); }
	setState(pl) {
		if (pl.heldActionCount !== this.state.heldActionCount) { // a swing, shot, reload or throw happened
			const t = ACTION_TRIGGER.get(pl.heldAction); if (t) this.trigger(t);
			const sub = ACTION_SUB.get(pl.heldAction);
			if (sub) for (const s of this.subsystems) s.animator.setParam(s.animator.paramIndex(sub), 1);
			if (pl.heldAction === 0 && this.subsystems.some((s) => s.data.kind === "melee")) for (const s of this.subsystems) if (s.data.kind === "shield") s.animator.setParam(s.animator.paramIndex("shieldMeleeAttack"), 1);
		}
		this.state = pl;
	}
	setHold(hold) {
		const h = hold ?? "hold:default";
		if (h === this.hold) return;
		const first = this.hold === undefined;
		this.hold = h; this.animator.setHold(this.animator.data.modes?.[h] ? h : null);
		if (hold && !first) this.trigger("deploy");
	}
	setSubsystems(list, heldFlags) {
		this.heldFlags = heldFlags;
		if (list === this.subsystemsFor) return;
		this.subsystemsFor = list;
		const old = this.subsystems;
		this.subsystems = (list ?? []).flatMap((d) => {
			const k = old.findIndex((s) => s.data === d);
			if (k >= 0) return old.splice(k, 1);
			const data = this.P.subsystems?.[d.animator];
			if (!data) return [];
			const an = new Animator(data);
			if (d.kind === "shield") an.setParam(an.paramIndex("shieldDeploy"), 1);
			return [{ data: d, animator: an, clips: this.clipSource(data), pose: null, masks: null, fade: d.fadeIn ? 0 : 1, block: 0,
				params: { lit: an.paramIndex("Lit"), aiming: an.paramIndex("Aiming"), rightArm: an.paramIndex("RightArmLayerWeight"), bothArms: an.paramIndex("BothArmsLayerWeight"), shieldBlocking: an.paramIndex("shieldBlocking") } }];
		});
	}
	maskPaths(name) { return name ? (this.P.masks?.[name] ?? null) : null; }
	update(dt, inputs, mode) {
		this.updateGesture(mode);
		this.animator.setMode(mode);
		drive(this.animator, this.P.animator.drive ?? [], inputs, this.settled ? dt : 0, (this.memory ??= { eventCount: inputs.eventCount }));
		if (this.settled) this.animator.step(dt); else { for (let t = 0; t < 2; t += 0.1) this.animator.step(0.1); this.settled = true; } // start already in the right stance
		const ok = this.pose.evaluate(this.clips);
		if (ok) { this.overlay(dt, inputs); this.pose.write(); this.afterPose(dt, inputs); }
		this.posed = ok;
		return ok;
	}
	overlay(dt, inputs) {
		const pose = this.pose, mf = this.state.modelFlags, blocking = !!(mf & 65536);
		for (const s of this.subsystems) {
			const d = s.data, an = s.animator, p = s.params;
			s.pose ??= pose.withAnimator(an);
			s.masks ??= { arm: pose.maskOf(this.maskPaths(d.mask)), twoHand: pose.maskOf(this.maskPaths(d.twoHandMask)), prop: d.propMask ? pose.maskOf(this.maskPaths(d.propMask)) : null, block: d.blockMask ? pose.maskOf(this.maskPaths(d.blockMask)) : null };
			an.setParam(p.lit, this.heldFlags & 2 ? 1 : 0); an.setParam(p.aiming, mf & 128 ? 1 : 0); an.setParam(p.shieldBlocking, blocking ? 1 : 0);
			an.step(dt);
			if (!s.pose.evaluate(s.clips)) continue;
			s.fade = d.fadeIn ? Math.min(1, s.fade + dt / d.fadeIn) : 1;
			if (d.kind === "shield") {
				const want = blocking ? 1 : 0;
				s.block += Math.sign(want - s.block) * Math.min(Math.abs(want - s.block), 4 * dt);
				pose.overlay(s.pose, s.masks.arm, s.fade * (d.weight ?? 1));
				if (s.masks.block && s.block > 0) pose.overlay(s.pose, s.masks.block, s.fade * (d.weight ?? 1) * s.block);
				continue;
			}
			if (d.kind !== "melee") { pose.overlay(s.pose, s.masks.arm, s.fade * (d.weight ?? 1)); continue; }
			const right = p.rightArm >= 0 ? an.params[p.rightArm] : 1, both = p.bothArms >= 0 ? an.params[p.bothArms] : 0;
			const vel = d.velocity ? curve(d.velocity.curve, Math.min(1, inputs.speed / Math.max(d.velocity.cap, 0.001))) : 1;
			pose.overlay(s.pose, s.masks.arm, s.fade * right * vel); pose.overlay(s.pose, s.masks.twoHand, s.fade * both * vel);
			if (d.propMask) pose.overlay(s.pose, s.masks.prop, s.fade * Math.max(right, both));
		}
	}
	updateGesture(mode) {
		const g = mode ? 0 : (this.state.gesture || 0), now = performance.now();
		if (g !== this.gesture) {
			this.gesture = g; this.endGesture();
			const def = g ? this.P.gestures?.[String(g)] : undefined, layer = def ? this.animator.layerIndex(def.layer) : -1;
			if (def && layer >= 0 && this.animator.crossFade(layer, def.state, 0.1)) {
				this.animator.fadeLayer(layer, 1, 0.1); this.gestureLayer = layer;
				this.gestureEnds = def.loop ? Infinity : now + 1000 * def.duration; this.hidesHeld = def.hideHeld === true;
			}
		} else if (this.gestureLayer >= 0 && now >= this.gestureEnds) this.endGesture();
	}
	endGesture() { if (this.gestureLayer >= 0) { this.animator.fadeLayer(this.gestureLayer, 0, 0.25); this.gestureLayer = -1; } this.hidesHeld = false; }
	afterPose(dt, inputs) { // bend the spine towards where the player is looking (up / down)
		if (this.spine.length !== SPINE.length) return;
		const k = 1 - Math.exp(-8 * dt), want = Math.max(-70, Math.min(70, this.state.lookPitch || 0));
		this.lookPitch += (want - this.lookPitch) * k;
		const mf = this.state.modelFlags;
		let w = Math.max(0.5 * (mf & 32 ? 0.5 : 1) - inputs.speed / 10, 0.1);
		if (mf & 4096 || ((mf & 512) && this.state.mountPose !== 128) || this.gestureLayer >= 0 || this.state.pose !== 0) w = 0;
		this.spineWeight += (w - this.spineWeight) * k;
		if (this.spineWeight < 0.001) return;
		this.rig.root.updateWorldMatrix(true, true); this.group.getWorldQuaternion(_q1); _v1.set(-1, 0, 0).applyQuaternion(_q1);
		for (let i = 0; i < this.spine.length; i++) this.spine[i].getWorldQuaternion(this.spineWorld[i]);
		const high = Math.min(1, Math.max(0, (this.lookPitch - 40) / 30)), angle = (-this.lookPitch * Math.PI) / 180;
		for (let i = 0; i < this.spine.length; i++) {
			const b = this.spine[i], f = SPINE_LOW[i] + (SPINE_HIGH[i] - SPINE_LOW[i]) * high;
			const world = _q1.setFromAxisAngle(_v1, angle * f * this.spineWeight).multiply(this.spineWorld[i]);
			b.quaternion.copy(b.parent.getWorldQuaternion(_q2).invert().multiply(world)); b.updateMatrixWorld(true);
		}
	}
}

export function createPlayers(ctx) {
	const stats = ctx.stats;
	const clipFiles = new Map(); // url -> { data } (decoded once, shared by every figure)
	function clipSource(data) { // file index of one animator description -> decoded clips, or null while downloading
		return (i) => {
			const url = data.files[i];
			let f = clipFiles.get(url);
			if (!f) {
				f = { data: null }; clipFiles.set(url, f);
				ctx.assets.fetchBuffer(url).then(decodeClips).then((d) => { f.data = d; ctx.wake(); ctx.invalidate(); }, (e) => { stats.err = "clips: " + String(e.message || e).slice(0, 80); });
			}
			return f.data;
		};
	}
	async function buildPlayer(pl, dist) {
		const manifest = await ctx.assets.loadManifest();
		const P = manifest.player, set = P.body.skinSets[String(pl.skinSet)];
		const worn = pl.wearing.map((id, i) => ({ w: (set && set.female && P.femaleWearables[String(id)]) || P.wearables[String(id)], parts: pl.wearingParts[i] || 0 })).filter((x) => x.w);
		const skinMask = worn.reduce((a, x) => a | (x.w.removeSkin || 0), 0), hairMask = worn.reduce((a, x) => a | (x.w.removeHair || 0), 0);
		const pieces = [];
		for (const id of pl.bodyParts) {
			const part = P.body.parts[String(id)]; if (!part || (part.removedBy & (part.slot === "hair" ? hairMask : skinMask)) !== 0) continue;
			const look = set && set[part.slot === "head" ? "head" : "body"], lods = (look && part.looks[look]) || Object.values(part.looks)[0];
			if (lods) pieces.push({ lods, hidden: null });
		}
		for (const x of worn) pieces.push({ lods: x.w.lods, hidden: hiddenParts(x.w.random, x.parts) });
		const prio = dist - 50; // players matter most: ahead of everything else in the download queue
		const rigSrc = await ctx.assets.loadGlb(P.rig, prio); if (!rigSrc) throw new Error("no player rig");
		const rig = indexRig(rigSrc.clone(true)), fig = new Figure(P, rig, pl, clipSource), group = fig.group;
		const rigBone = (b) => { let offset = null; for (let n = b; n; n = n.parent) { const t = rig.byName.get(nameOf(n)); if (t) return { target: t, offset }; const m = new THREE.Matrix4().compose(n.position, n.quaternion, n.scale); offset = (offset || new THREE.Matrix4()).premultiply(m); } return { target: rig.root, offset }; };
		let meshes = 0;
		await Promise.all(pieces.map(async (piece) => {
			const lod = piece.lods.find((l) => dist <= l.max) || piece.lods[piece.lods.length - 1];
			const src = await ctx.assets.loadGlb(lod.url, prio); if (!src) return;
			src.traverse((o) => {
				if (!o.isSkinnedMesh) return;
				if (piece.hidden && (piece.hidden.has(nameOf(o)) || (o.parent && piece.hidden.has(nameOf(o.parent))))) return;
				const targets = [], inverses = o.skeleton.bones.map((b, i) => { const { target, offset } = rigBone(b); targets.push(target); return offset ? offset.clone().multiply(o.skeleton.boneInverses[i]) : o.skeleton.boneInverses[i]; });
				const sm = new THREE.SkinnedMesh(o.geometry, o.material);
				sm.bind(new THREE.Skeleton(targets, inverses), o.bindMatrix); sm.frustumCulled = false; sm.castShadow = true; sm.receiveShadow = true; ctx.gfx.ownDepth(sm);
				group.add(sm); meshes++;
			});
		}));
		if (!meshes) throw new Error("no player meshes");
		return fig;
	}
	function tickPlayer(it, dt, now) { // returns false once there is nothing left to animate (asleep and settled)
		if (it.pl && it.pl.pose === 2 && it.asleep > 0.5 && it.snaps.length <= 1) return false;
		const moved = ctx.entities.glide(it, now);
		if (dt > 0) it.vel.lerp(moved, 1 - Math.exp(-dt / 0.15));
		const fig = it.fig; if (!fig) return true;
		const pl = it.pl, inp = it.inputs, seated = !!(pl.modelFlags & 512);
		inp.speed = seated ? 0 : Math.hypot(it.vel.x, it.vel.z);
		inp.forward = seated ? 0 : it.vel.dot(_v1.copy(FORWARD).applyQuaternion(it.group.quaternion));
		inp.right = seated ? 0 : it.vel.dot(_v1.copy(RIGHT).applyQuaternion(it.group.quaternion));
		inp.flags = it.flags; inp.modelFlags = pl.modelFlags; inp.mountPose = pl.mountPose; inp.waterLevel = pl.waterLevel;
		const ok = fig.update(dt, inp, pl.pose === 2 ? "sleeping" : pl.pose === 3 ? "wounded" : null);
		if (ok && it.stand) { it.group.remove(it.stand); it.stand = null; fig.group.visible = true; stats.figures++; }
		for (const run of it.runs) if (run) run.holder.visible = !(fig.hidesHeld && !run.holstered);
		it.asleep = ok && pl.pose === 2 ? it.asleep + dt : 0;
		return true;
	}
	return { clipSource, buildPlayer, tickPlayer };
}
