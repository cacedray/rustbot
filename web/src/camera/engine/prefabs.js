// Prefab -> pieces: which models a prefab is made of (with its children, building grade variants and conditional
// parts), which level of detail to show at a distance, and the parts that turn (turrets, SAM sites, doors).
import * as THREE from "three";

export const GRADES = ["twigs", "wood", "stone", "metal", "toptier"];
export const OPEN = 8; // BaseEntity.Flags.Open
export const compose = (p, r, s) => new THREE.Matrix4().compose(new THREE.Vector3(...(p || [0, 0, 0])), new THREE.Quaternion(...(r || [0, 0, 0, 1])), new THREE.Vector3(...(s || [1, 1, 1])));
export function condOk(c, flags, variant) {
	if (c.variant !== undefined) return variant === c.variant;
	if (c.variantBit !== undefined) return (variant & (1 << 30)) === 0 || !!(variant & (1 << c.variantBit));
	return (c.any ? (flags & c.flags) !== 0 : (flags & c.flags) === c.flags) && (flags & (c.notFlags || 0)) === 0;
}
export function whenOk(when, flags, variant) {
	if (!when) return true;
	for (const s of when) if ((s.or ? s.or.some((e) => condOk(e, flags, variant)) : condOk(s, flags, variant)) !== s.shown) return false;
	return true;
}
export function pickLod(lods, d) {
	for (const l of lods) { if (l.billboard) continue; if (d >= l.minDistance && (l.maxDistance == null || d < l.maxDistance)) return l; }
	return null;
}
// Near a boundary between two levels of detail the one shown is kept a little longer either way, so a view that
// hovers at the boundary (or a camera that turns while moving) does not swap the model back and forth.
// cur: the level shown now (null: none, undefined: nothing decided yet).
export function pickLodKeep(lods, d, cur) {
	const want = pickLod(lods, d);
	if (want === cur || cur === undefined) return want;
	const m = Math.max(2, d * 0.06);
	if (cur) return d >= cur.minDistance - m && (cur.maxDistance == null || d < cur.maxDistance + m) ? cur : want;
	return pickLod(lods, d + m) && pickLod(lods, Math.max(0, d - m)) ? want : null; // none shown: back once clearly inside a level
}
// A model already sits in its rest pose. A moving part only adds the turn away from rest, taken about its pivot
// frame: frame * (current * rest^-1) * frame^-1. The turn comes from one of the entity's joint rotations (turret
// yaw and pitch, SAM site), or from the open flag (doors). A part on a turning parent takes the parent's turn first.
export function spinTurn(sp, item, out) {
	if (sp.parent) spinTurn(sp.parent, item, out);
	const pv = sp.pivot !== undefined && sp.pivot !== null && item.pivots ? item.pivots[sp.pivot] : null;
	let q = null;
	if (pv && (pv[0] || pv[1] || pv[2] || pv[3])) q = new THREE.Quaternion(pv[0], -pv[1], -pv[2], pv[3]).normalize(); // Unity -> model space
	else if (sp.open && (item.flags & OPEN)) q = new THREE.Quaternion(...sp.open);
	if (!q) return out;
	const frame = compose(sp.p, sp.r, sp.s), rest = new THREE.Quaternion(...(sp.rest || [0, 0, 0, 1]));
	return out.multiply(frame).multiply(new THREE.Matrix4().makeRotationFromQuaternion(q.multiply(rest.invert()))).multiply(frame.clone().invert());
}
export const pieceMatrix = (item, piece) => (piece.spin ? spinTurn(piece.spin, item, piece.matrix.clone()) : piece.matrix);

export function createPrefabs(ctx) {
	const prefabs = ctx.assets.prefabs;
	// extra (optional) collects the flame and lamp glows the prefab carries.
	function collect(prefab, st, matrix, out, depth, biome, skinKey = "0", extra = null) {
		const add = (lods, when, spin, box) => { if (lods && lods.length) out.push({ lods, when, spin, box, matrix: matrix.clone(), holder: null, url: undefined }); };
		if (prefab.lods) add(prefab.lods);
		if (extra) for (const f of prefab.flares || []) extra.flares.push({ flare: f, matrix: matrix.clone() });
		const hasSkin = (prefab.parts || []).some((e) => String(e.skin) === skinKey);
		for (const e of prefab.parts || []) {
			// hlod = merged far stand-ins, interior = inside caves and buildings: neither is seen from a camera outside
			if (e.kind === "hlod" || e.kind === "interior" || (e.biomes && !e.biomes.includes(biome))) continue;
			if (hasSkin ? String(e.skin) !== skinKey : e.skin) continue;
			add(e.lods, e.when, e.spin, e.box);
		}
		if (depth < 2) for (const c of prefab.children || []) { const cp = prefabs[c.id]; if (cp && !c.entity) collect(cp, st, matrix.clone().multiply(compose(c.p, c.r, c.s)), out, depth + 1, biome, "0", extra); }
		if (depth === 0 && prefab.variants) {
			const g = GRADES[st.grade], vid = g ? (prefab.variants[`${g}:${st.skin}`] ?? prefab.variants[g]) : undefined;
			const v = vid !== undefined ? prefabs[vid] : null;
			if (v) {
				collect(v, st, matrix, out, 1, biome, "0", extra);
				const ms = BigInt(st.ms || "0");
				(v.conditionalModels || []).forEach((c, i) => {
					const cp = prefabs[c.id];
					if (!((ms >> BigInt(i)) & 1n) || !cp || c.wallpaper === true || c.client === false) return;
					collect(cp, st, matrix.clone().multiply(compose(c.p, c.r, [1, 1, 1])), out, 1, biome, "0", extra);
				});
			}
		}
	}
	// Where a piece's model sits in the world (item.group must be in the scene).
	const _w = new THREE.Matrix4();
	function worldOf(item, piece) { item.group.updateMatrixWorld(true); return _w.multiplyMatrices(item.content.matrixWorld, pieceMatrix(item, piece)); }
	function respin(item) { // the joints moved: put the turning parts where they are now
		for (const p of item.pieces) {
			if (!p.spin) continue;
			if (p.holder) { p.holder.matrix.copy(pieceMatrix(item, p)); p.holder.matrixWorldNeedsUpdate = true; }
			if (p.inst) ctx.batches.move(p.inst, worldOf(item, p));
		}
		if (item.creature && item.creatureDef.spin) { item.creature.group.matrix.copy(spinTurn(item.creatureDef.spin, item, new THREE.Matrix4())); item.creature.group.matrixWorldNeedsUpdate = true; }
		ctx.invalidate();
	}
	// The game moved or turned a batched item: its copies follow.
	function moveItem(item) { for (const p of item.pieces) if (p.inst && p.inst.length) ctx.batches.move(p.inst, worldOf(item, p)); }
	// The item is gone: its copies leave the batches.
	function releaseItem(item) { for (const p of item.pieces) { ctx.batches.remove(p.inst); p.inst = null; } }
	function holderOf(item, piece) {
		if (!piece.holder) {
			piece.holder = new THREE.Group(); piece.holder.matrixAutoUpdate = false;
			piece.holder.matrix.copy(pieceMatrix(item, piece)); piece.holder.matrixWorldNeedsUpdate = true; item.content.add(piece.holder);
		}
		return piece.holder;
	}
	// item.batch: a static item, drawn as copies in the shared batches (batches.js); anything else (held items) gets
	// its own clone of the model. Either way the old model stays until the new one is ready: no frame without it.
	function updatePiece(item, piece, dist) {
		const lod = whenOk(piece.when, item.flags, item.variant) ? pickLodKeep(piece.lods, dist * ctx.Q.lodBias, piece.lod) : null;
		piece.lod = lod;
		const url = lod ? lod.url : null;
		if (url === piece.url) return;
		piece.url = url;
		ctx.stats.counts.lodSwaps++;
		const show = (src) => {
			ctx.batches.remove(piece.inst); piece.inst = null;
			if (piece.holder) piece.holder.clear();
			if (!src) return;
			if (item.batch && (piece.inst = ctx.batches.add(src, worldOf(item, piece)))) return;
			holderOf(item, piece).add(src.clone(true));
		};
		if (!url) { show(null); ctx.invalidate(); return; }
		ctx.assets.loadGlb(url, dist + (item.isMap ? 1000 : 0)).then((src) => { if (piece.url !== url || item.gone) return; show(src); ctx.invalidate(); });
	}
	return { collect, respin, moveItem, releaseItem, updatePiece };
}
