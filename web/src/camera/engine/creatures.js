// Rigged models: animals, and machines whose moving part is a skeleton (the SAM site's launcher).
// prefab.animated = { lods, animator, spin?, pivots?, shows? }: one model that carries its own skeleton, and an
// animator like the player's, fed from the entity's speed, flags, numbers and joint rotations.
import * as THREE from "three";
import * as SkeletonUtils from "three/addons/utils/SkeletonUtils.js";
import { Animator, Pose, drive } from "./animator.js";
import { indexRig, nameOf, FORWARD, RIGHT } from "./players.js";
import { whenOk, pickLod } from "./prefabs.js";

const _v1 = new THREE.Vector3();

class Creature {
	constructor(def, src, url, clipSource, ownDepth) {
		this.def = def; this.group = new THREE.Group();
		const model = SkeletonUtils.clone(src);
		model.traverse((o) => { if (o.isMesh) o.frustumCulled = false; if (o.isSkinnedMesh) ownDepth(o); });
		const rig = indexRig(model);
		this.bones = new Map(rig.paths.map((p, i) => [p, rig.bones[i]]));
		this.meshes = new Map(); for (const c of model.children) if (c !== rig.root) this.meshes.set(nameOf(c), c);
		this.animator = new Animator(def.animator); this.clips = clipSource(def.animator);
		this.pose = new Pose(rig.bones, rig.paths, url, this.animator);
		this.group.add(model); this.settled = false; this.memory = null; this.posed = false;
	}
	update(dt, inputs) {
		const A = this.animator;
		drive(A, this.def.animator.drive ?? [], inputs, this.settled ? dt : 0, (this.memory ??= { eventCount: inputs.eventCount }));
		if (this.settled) A.step(dt); else { for (let t = 0; t < 2; t += 0.1) A.step(0.1); this.settled = true; }
		const ok = this.pose.evaluate(this.clips);
		if (ok) {
			this.pose.write();
			for (const { bone, pivot } of this.def.pivots ?? []) { const q = inputs.pivots && inputs.pivots[pivot], b = this.bones.get(bone); if (q && b && (q[0] || q[1] || q[2] || q[3])) b.quaternion.set(q[0], -q[1], -q[2], q[3]); }
			for (const { renderers, when } of this.def.shows ?? []) { const on = whenOk(when, inputs.flags, 0); for (const n of renderers) { const m = this.meshes.get(n); if (m) m.visible = on; } }
		}
		this.posed = ok;
		return ok;
	}
}

export function createCreatures(ctx) {
	const stats = ctx.stats;
	function dropCreature(it) {
		if (!it.creature) return;
		it.creature.group.removeFromParent(); it.creature.group.traverse((o) => { if (o.customDepthMaterial) o.customDepthMaterial.dispose(); });
		it.creature = null; ctx.invalidate();
	}
	function updateCreature(it, dist) { // nearer or farther: swap to the matching level of detail (none at all when far away)
		const lod = pickLod(it.creatureDef.lods, dist * ctx.Q.lodBias), url = lod ? lod.url : null;
		if (url === it.creatureUrl) return;
		it.creatureUrl = url;
		if (!url) { dropCreature(it); return; }
		ctx.assets.loadGlb(url, dist - 20).then((src) => {
			if (it.creatureUrl !== url || it.gone || !src) return;
			dropCreature(it);
			const c = new Creature(it.creatureDef, src, url, ctx.players.clipSource, ctx.gfx.ownDepth);
			c.group.visible = false; // shown with its first pose, not in the stiff modelling pose
			if (it.creatureDef.spin) c.group.matrixAutoUpdate = false;
			it.creature = c; it.content.add(c.group); ctx.prefabTools.respin(it); ctx.wake(); ctx.invalidate();
		}, (e) => { stats.err = "animated model: " + String(e.message || e).slice(0, 80); });
	}
	function tickCreature(it, dt, now) {
		const moved = ctx.entities.glide(it, now);
		if (dt > 0) it.vel.lerp(moved, 1 - Math.exp(-dt / 0.15));
		const c = it.creature;
		if (!c) return it.snaps.length > 1;
		const inp = it.inputs;
		inp.speed = Math.hypot(it.vel.x, it.vel.z);
		inp.forward = it.vel.dot(_v1.copy(FORWARD).applyQuaternion(it.group.quaternion));
		inp.right = it.vel.dot(_v1.copy(RIGHT).applyQuaternion(it.group.quaternion));
		inp.flags = it.flags; inp.values = it.values; inp.pivots = it.pivots; inp.event = it.lastEvent; inp.eventCount = it.eventCount;
		if (c.update(dt, inp) && !c.group.visible) c.group.visible = true;
		return true;
	}
	return { updateCreature, tickCreature, dropCreature };
}
