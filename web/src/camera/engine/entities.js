// Entities: what the camera reports (and what the host adds from saved map data), the map's own prefabs (monuments,
// rocks, decor), movement between the game's updates, levels of detail, and the small flame and lamp glows.
import * as THREE from "three";
import { curve } from "./animator.js";
import { whenOk } from "./prefabs.js";
import { normPl } from "./players.js";

const DEG = Math.PI / 180;
const HOUR = 12; // always midday: lamps that only burn at night stay dark
const unityQuat = (r) => new THREE.Quaternion().setFromEuler(new THREE.Euler(-r[0] * DEG, -r[1] * DEG, r[2] * DEG, "YXZ"));
function place(obj, p, rDeg, s) {
	obj.position.set(p[0], p[1], -p[2]);
	obj.quaternion.setFromEuler(new THREE.Euler(-rDeg[0] * DEG, -rDeg[1] * DEG, rDeg[2] * DEG, "YXZ"));
	if (Array.isArray(s)) obj.scale.set(s[0], s[1], s[2]); else obj.scale.setScalar(s || 1);
}
function sampleSnaps(snaps, t, pos, quat, vel) { // vel: how fast the player is really moving at that moment, whatever the frame rate
	let hi = snaps.length - 1;
	for (let i = 0; i < snaps.length; i++) if (snaps[i].time > t) { hi = i; break; }
	const b = snaps[hi], a = snaps[Math.max(0, hi - 1)], f = b.time > a.time ? Math.min(1, Math.max(0, (t - a.time) / (b.time - a.time))) : 1;
	pos.lerpVectors(a.pos, b.pos, f); quat.slerpQuaternions(a.quat, b.quat, f);
	const span = (b.time - a.time) / 1000;
	if (span > 0 && t >= a.time && t <= b.time) vel.subVectors(b.pos, a.pos).divideScalar(span); else vel.set(0, 0, 0);
}
const glowTexture = () => { const c = document.createElement("canvas"); c.width = c.height = 64; const x = c.getContext("2d"), g = x.createRadialGradient(32, 32, 0, 32, 32, 32); g.addColorStop(0, "rgba(255,255,255,1)"); g.addColorStop(0.25, "rgba(255,255,255,0.55)"); g.addColorStop(1, "rgba(255,255,255,0)"); x.fillStyle = g; x.fillRect(0, 0, 64, 64); return new THREE.CanvasTexture(c); };

export function createEntities(ctx) {
	const { scene, camera } = ctx, stats = ctx.stats, prefabs = ctx.assets.prefabs;
	const items = new Map(); // id -> item
	const mapItems = [];
	const capsule = new THREE.CapsuleGeometry(0.3, 1.2, 4, 12).translate(0, 0.9, 0);
	const capsuleMat = new THREE.MeshStandardMaterial({ color: 0xc23b2b, roughness: 0.8 });
	const boxGeo = new THREE.BoxGeometry(1, 1, 1);

	function buildItem(st, isMap) {
		const item = { prefab: st.prefab, group: new THREE.Group(), content: new THREE.Group(), pieces: [], flags: st.flags || 0, variant: st.variant || 0, key: "", tf: "", name: st.name, player: st.player, isMap,
			flares: [], runs: [], gone: false, saved: false, batch: !st.player, // batch: static, drawn as copies in the shared batches
			pivots: st.pivots || [], values: st.values || [], lastEvent: st.lastEvent || 0, eventCount: st.eventCount || 0, creatureDef: null, creature: null, creatureUrl: undefined,
			pl: st.player ? normPl(st.pl || {}) : null, fig: null, stand: null, snaps: [], vel: new THREE.Vector3(), lastPos: new THREE.Vector3(), asleep: 0,
			inputs: { speed: 0, forward: 0, right: 0, flags: 0, modelFlags: 0, mountPose: 0, waterLevel: 0, event: 0, eventCount: 0 },
			heldKey: "", heldWant: null, heldMain: null, heldSubsystems: null };
		place(item.group, st.p, st.r, isMap ? st.s : st.scale); item.lastPos.copy(item.group.position);
		item.content.rotation.y = Math.PI; item.group.add(item.content); // models are stored turned half round relative to their placement
		if (st.player) {
			// A plain stand-in first, swapped for the dressed figure as soon as it is ready.
			const lying = item.pl.pose === 2 || item.pl.pose === 3;
			const stand = new THREE.Mesh(capsule, capsuleMat); stand.castShadow = true; if (lying) { stand.rotation.x = Math.PI / 2; stand.position.set(0, 0.3, -0.9); }
			item.stand = stand; item.group.add(stand);
			// The figure stays hidden until its first pose is ready (the animation clips load separately), then replaces the stand-in.
			if (item.pl.bodyParts.length) ctx.players.buildPlayer(item.pl, item.group.position.distanceTo(camera.position)).then((fig) => { if (item.gone) return; item.fig = fig; fig.group.visible = false; item.content.add(fig.group); ctx.held.heldSoon(item); ctx.wake(); ctx.invalidate(); }, (e) => { stats.err = "player: " + String(e.message || e).slice(0, 90); });
		}
		else {
			const prefab = prefabs[st.prefab];
			if (!prefab) { stats.noPrefab++; }
			else {
				const extra = { flares: [] };
				ctx.prefabTools.collect(prefab, st, new THREE.Matrix4(), item.pieces, 0, ctx.biome, "0", extra);
				item.flares = isMap ? [] : extra.flares;
				if (prefab.animated && !isMap) { item.creatureDef = prefab.animated; item.batch = false; } // animals walk between updates
				if (!item.pieces.length && !prefab.animated && prefab.bounds && !prefab.variants && !isMap) {
					const b = prefab.bounds, m = new THREE.Mesh(boxGeo, new THREE.MeshStandardMaterial({ color: prefab.color || "#888888", roughness: 0.9 }));
					m.position.set(b.center[0], b.center[1], b.center[2]); m.scale.set(b.extents[0] * 2, b.extents[1] * 2, b.extents[2] * 2); item.content.add(m);
				}
			}
		}
		scene.add(item.group);
		return item;
	}
	function dropItem(it) { it.gone = true; ctx.prefabTools.releaseItem(it); scene.remove(it.group); ctx.invalidate(); }
	function removeItem(id) { const it = items.get(id); if (it) { dropItem(it); items.delete(id); } }
	// A player is only rebuilt when the looks change; stance, movement and what is held are animated on the same figure.
	const keyOf = (e) => e.player && e.pl ? `P|${e.pl.skinSet}|${e.pl.wearing.join(',')}|${(e.pl.wearingParts || []).join(',')}|${e.pl.bodyParts.join(',')}` : prefabs[e.prefab] && prefabs[e.prefab].animated ? `A|${e.prefab}|${e.skin}|${e.variant}` : `${e.prefab}|${e.grade}|${e.skin}|${e.ms}|${e.flags}|${e.variant}`;
	const tfOf = (e) => `${e.p[0].toFixed(3)},${e.p[1].toFixed(3)},${e.p[2].toFixed(3)},${e.r[0].toFixed(2)},${e.r[1].toFixed(2)},${e.r[2].toFixed(2)},${e.scale}`;

	// ---------------- movement between the game's updates ----------------
	function pushSnap(it, e, time) {
		const pos = new THREE.Vector3(e.p[0], e.p[1], -e.p[2]), quat = unityQuat(e.r), last = it.snaps[it.snaps.length - 1];
		if (last && last.pos.distanceToSquared(pos) < 1e-8 && last.quat.angleTo(quat) < 1e-4) return;
		// stood still for a while, then moved: the move starts now, not back when the last update came
		if (last && time - last.time > Math.max(250, 2 * ctx.pose.renderDelay())) it.snaps.push({ time: time - 100, pos: last.pos, quat: last.quat });
		it.snaps.push({ time, pos, quat });
		if (it.snaps.length > 32) it.snaps.splice(0, it.snaps.length - 32);
	}
	const _vel = new THREE.Vector3(), _was = new THREE.Vector3();
	function glide(it, now) { // moves it to where it was a moment ago; returns its speed (a shared vector, use it at once)
		_vel.set(0, 0, 0);
		if (it.snaps.length > 1) {
			_was.copy(it.group.position);
			sampleSnaps(it.snaps, now - ctx.pose.renderDelay(), it.group.position, it.group.quaternion, _vel);
			if (!_was.equals(it.group.position)) ctx.lodDirty = true;
			if (now - it.snaps[it.snaps.length - 1].time > 2000) it.snaps.splice(0, it.snaps.length - 1); // arrived: nothing left to play
		}
		return _vel;
	}

	// v: { ents, removed, all, time, at }. saved: the entities come from stored map data, not from the camera, so a
	// camera message that lists "everything" does not drop them; only removeEntities does.
	async function applyEntities(v, saved) {
		if (v.all) { const keep = new Set(v.ents.map((e) => e.id)); for (const [id, it] of [...items]) if (!keep.has(id) && !it.saved) removeItem(id); }
		for (const id of v.removed || []) removeItem(id);
		if (!v.ents.length) return;
		const need = v.ents.filter((e) => !e.player && !prefabs[e.prefab]).map((e) => e.prefab);
		if (need.length) await ctx.assets.ensurePrefabs(need).catch((e) => { stats.err = String(e.message); });
		if (ctx.disposed) return;
		const at = v.at;
		for (const e of v.ents) {
			let it = items.get(e.id); const key = keyOf(e), tf = tfOf(e);
			if (it && it.key !== key) { removeItem(e.id); it = null; }
			if (!it) {
				it = buildItem(e, false); it.key = key; it.tf = tf; it.saved = !!saved; items.set(e.id, it); lodItem(it); ctx.lodDirty = true; ctx.invalidate();
				if (e.player || it.creatureDef) { it.snaps.push({ time: at, pos: it.group.position.clone(), quat: it.group.quaternion.clone() }); ctx.wake(); }
			}
			else if (e.player) {
				// Players glide between updates instead of jumping; stance, look direction and held item go to the animator.
				it.flags = e.flags || 0;
				if (it.tf !== tf) {
					it.tf = tf;
					if (v.time) pushSnap(it, e, at);
					else { place(it.group, e.p, e.r, e.scale); it.snaps.length = 0; it.snaps.push({ time: at, pos: it.group.position.clone(), quat: it.group.quaternion.clone() }); ctx.lodDirty = true; }
				}
				const pl = normPl(e.pl || {});
				if (it.fig) it.fig.setState(pl);
				it.pl = pl; ctx.held.heldSoon(it); ctx.wake(); ctx.invalidate();
			}
			else {
				// joints (turret and SAM aim), animation numbers and flags can change without the thing moving
				const joints = JSON.stringify(e.pivots || []);
				if (it.creatureDef && it.flags !== (e.flags || 0)) { it.flags = e.flags || 0; ctx.lodDirty = true; }
				it.values = e.values || []; it.lastEvent = e.lastEvent || 0; it.eventCount = e.eventCount || 0;
				if (joints !== it.joints) { it.joints = joints; it.pivots = e.pivots || []; ctx.prefabTools.respin(it); }
				if (it.tf !== tf) {
					it.tf = tf;
					if (it.creatureDef && v.time) pushSnap(it, e, at); // animals walk between updates like players do
					else { place(it.group, e.p, e.r, e.scale); it.snaps.length = 0; for (const p of it.pieces) p.inv = null; if (it.batch) ctx.prefabTools.moveItem(it); }
					ctx.lodDirty = true; ctx.invalidate();
				}
				if (it.creatureDef) ctx.wake();
			}
			if (!saved) it.saved = false; // the camera has seen it now: it is live data from here on
			it.name = e.name;
		}
		stats.entities = items.size;
	}

	// ---------------- map prefabs (monuments, rocks, decor) ----------------
	// Called each time the detailed ground re-centres. Only the difference changes: what is still in range stays as it
	// is, what came into range is added, what fell out of range goes. (Rebuilding them all made everything from the
	// map file blink out and back every ~100 m of flight.)
	const mapKey = (p) => `${p.id}|${p.p[0]},${p.p[1]},${p.p[2]}`;
	let mapBusy = null;
	async function loadMapPrefabs(x, z) {
		const run = mapBusy = {}; // a newer call wins over one still waiting for its prefab data
		const list = await ctx.worldClient.prefabsNear(x, z, ctx.Q.mapRadius, ctx.Q.mapLimit);
		await ctx.assets.ensurePrefabs(list.map((p) => p.id));
		if (ctx.disposed || run !== mapBusy) return;
		const want = new Map(); for (const p of list) if (prefabs[p.id]) want.set(mapKey(p), p);
		let kept = 0, added = 0, dropped = 0;
		for (let i = mapItems.length - 1; i >= 0; i--) {
			const it = mapItems[i];
			if (want.has(it.mapKey)) { want.delete(it.mapKey); kept++; continue; }
			dropItem(it); mapItems.splice(i, 1); dropped++;
		}
		for (const [k, p] of want) {
			const it = buildItem({ prefab: p.id, p: p.p, r: p.r, s: p.s, grade: 0, skin: "0", ms: "0", flags: 0 }, true);
			it.mapKey = k; mapItems.push(it); lodItem(it); added++;
		}
		const c = stats.counts; c.mapAdds += added; c.mapDrops += dropped;
		stats.mapPrefabs = mapItems.length; ctx.lodDirty = true; ctx.invalidate();
	}

	// ---------------- levels of detail ----------------
	const tmp = new THREE.Vector3();
	function lodItem(it) {
		if (!it.pieces.length) return;
		const { updatePiece } = ctx.prefabTools;
		const d = it.group.position.distanceTo(camera.position);
		for (const p of it.pieces) {
			let pd = d;
			if (p.box) { // nearest point of the part's own box: monument parts sit far from the prefab origin
				if (!p.inv) { it.group.updateMatrixWorld(true); p.inv = new THREE.Matrix4().multiplyMatrices(it.content.matrixWorld, p.matrix).invert(); p.b3 = new THREE.Box3().setFromCenterAndSize(new THREE.Vector3(...p.box.center), new THREE.Vector3(...p.box.size)); }
				pd = p.b3.distanceToPoint(tmp.copy(camera.position).applyMatrix4(p.inv)) * it.group.scale.x;
			}
			updatePiece(it, p, pd);
		}
	}
	function refreshLods() {
		const { updatePiece } = ctx.prefabTools;
		for (const it of items.values()) lodItem(it);
		for (const it of mapItems) lodItem(it);
		for (const it of items.values()) {
			if (it.creatureDef) ctx.creatures.updateCreature(it, it.group.position.distanceTo(camera.position));
			if (!it.runs.length) continue;
			const d = it.group.position.distanceTo(camera.position);
			for (const run of it.runs) if (run) for (const part of run.parts) for (const p of part.pieces) updatePiece(part, p, d);
		}
	}

	// ---------------- flame and lamp glows ----------------
	// Only the glow itself is drawn; there are no real lights in full daylight.
	const glowTex = glowTexture();
	const glowMats = new Map();
	function glowMat(color) {
		const m = Math.max(color[0], color[1], color[2], 1e-6), key = color.map((c) => (c / m).toFixed(2)).join(",");
		let mat = glowMats.get(key);
		if (!mat) { mat = new THREE.SpriteMaterial({ map: glowTex, color: new THREE.Color().setRGB(color[0] / m, color[1] / m, color[2] / m), blending: THREE.AdditiveBlending, depthWrite: false, transparent: true, fog: false, toneMapped: false }); glowMats.set(key, mat); }
		return mat;
	}
	let glowing = 0;
	function updateGlows() {
		glowing = 0;
		const glow = (src, parent, flags, visible) => { // the flame or lamp glow itself
			const f = src.flare, on = visible && whenOk(f.when, flags, 0) && (!f.schedule || curve(f.schedule, HOUR) > 0.01);
			if (!on) { if (src.sprite) src.sprite.visible = false; return; }
			if (!src.sprite) { src.sprite = new THREE.Sprite(glowMat(f.color)); src.sprite.position.fromArray(f.p).applyMatrix4(src.matrix); src.sprite.renderOrder = 5; parent.add(src.sprite); }
			const size = f.particles ? 0.42 : Math.min(1.2, Math.max(0.12, 2 * Math.hypot(...f.up)));
			src.sprite.visible = true; src.sprite.scale.setScalar(size); glowing++;
		};
		for (const it of items.values()) {
			for (const s of it.flares) glow(s, it.content, it.flags, true);
			for (const run of it.runs || []) if (run) for (const s of run.flares) glow(s, run.holder, s.part.flags, run.holder.visible);
		}
		stats.glows = glowing;
	}

	function dispose() {
		capsule.dispose(); capsuleMat.dispose(); boxGeo.dispose(); glowTex.dispose();
		for (const m of glowMats.values()) m.dispose();
	}
	return { items, mapItems, capsule, buildItem, removeItem, applyEntities, glide, loadMapPrefabs, refreshLods, updateGlows, dispose };
}
