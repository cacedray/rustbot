// What a player holds: the model in the hand (or holstered on the body), with its flame or lamp glow.
import * as THREE from "three";
import { compose } from "./prefabs.js";

const DEG = Math.PI / 180;
const heldStates = (pl) => (pl.held ? [pl.held, ...pl.carried] : pl.carried);
const heldKeyOf = (pl) => heldStates(pl).map((h, i) => `${i === 0 && pl.held ? "*" : ""}${h.holstered ? "h" : ""}${h.prefab}:${(h.attachments || []).map((a) => a.prefab).join(",")}`).join(";");
// Unity euler degrees -> rotation inside a model (models are stored mirrored in X)
const modelQuat = (r) => { const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(r[0] * DEG, r[1] * DEG, r[2] * DEG, "YXZ")); return [q.x, -q.y, -q.z, q.w]; };

export function createHeld(ctx) {
	const stats = ctx.stats, prefabs = ctx.assets.prefabs;
	function buildRun(item, h) {
		const hp = prefabs[h.prefab];
		if (!hp || !hp.held) return null;
		const holster = hp.held.holster;
		if (h.holstered && !holster) return null;
		const bone = item.fig.bone(h.holstered ? holster.bone : hp.held.bone);
		if (!bone) return null;
		const run = { hold: hp.held.hold, holstered: !!h.holstered, subsystems: hp.held.subsystems || null, parts: [], holder: new THREE.Group(), flares: [] };
		bone.add(run.holder); // the hand bone carries it from here on
		const base = h.holstered ? compose(holster.p, holster.r, [1, 1, 1]) : new THREE.Matrix4();
		const addPart = (prefab, flags, m) => {
			const part = { flags, variant: 0, content: run.holder, pieces: [], isMap: false };
			run.parts.push(part);
			if (!prefab) return;
			const extra = { flares: [] };
			ctx.prefabTools.collect(prefab, { grade: 0, skin: "0", ms: "0" }, base.clone().multiply(m), part.pieces, 0, ctx.biome, "0", extra);
			for (const f of extra.flares) run.flares.push({ ...f, part });
		};
		addPart(hp, h.flags, new THREE.Matrix4());
		for (const a of h.attachments || []) addPart(prefabs[a.prefab], a.flags, compose([-a.p[0], a.p[1], a.p[2]], modelQuat(a.r), [1, 1, 1]));
		return run;
	}
	function dropRun(run) { if (!run) return; for (const f of run.flares) if (f.sprite) f.sprite.removeFromParent(); run.holder.removeFromParent(); }
	const heldSoon = (item) => syncHeld(item).catch((e) => { stats.err = "held item: " + String(e.message || e).slice(0, 90); });
	async function syncHeld(item) {
		const fig = item.fig; if (!fig || item.gone) return;
		const key = heldKeyOf(item.pl);
		if (key !== item.heldKey && key !== item.heldWant) {
			item.heldWant = key;
			await ctx.assets.ensurePrefabs(heldStates(item.pl).flatMap((h) => [h.prefab, ...(h.attachments || []).map((a) => a.prefab)])).catch(() => {});
			if (item.heldWant !== key || item.gone) return; // something newer came in while the prefab data loaded
			for (const run of item.runs) dropRun(run);
			const states = heldStates(item.pl);
			item.runs = states.map((h) => buildRun(item, h));
			item.heldKey = key; item.heldMain = item.pl.held ? item.runs[0] : null;
			const subs = item.runs.filter((r) => r && !r.holstered).flatMap((r) => r.subsystems || []).filter((s) => !s.whenFlags);
			item.heldSubsystems = subs.length ? subs : null;
			ctx.lodDirty = true;
		}
		if (key === item.heldKey) {
			const states = heldStates(item.pl);
			item.runs.forEach((run, i) => {
				if (!run) return;
				const h = states[i];
				if (run.parts[0].flags !== h.flags) { run.parts[0].flags = h.flags; ctx.lodDirty = true; }
				(h.attachments || []).forEach((a, k) => { if (run.parts[k + 1] && run.parts[k + 1].flags !== a.flags) { run.parts[k + 1].flags = a.flags; ctx.lodDirty = true; } });
			});
			fig.setHold(item.heldMain ? item.heldMain.hold : null);
			fig.setSubsystems(item.heldSubsystems, item.heldMain ? item.heldMain.parts[0].flags : 0);
		}
		ctx.wake(); ctx.invalidate();
	}
	return { heldSoon, dropRun };
}
