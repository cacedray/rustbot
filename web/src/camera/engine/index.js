// Rust+ camera, rendered locally: the engine. One factory, no globals; the host owns every bit of page around the
// canvases and feeds in what the game sends (views, trees, rays, status), in the shapes the spike's server pushes.
//  - draws only when something changed (a still camera costs nothing between updates)
//  - terrain in three rings of falling detail, trees instanced, nearest models loaded first
//  - always full daylight: sun shadows, physical sky and sky reflections, fixed at midday
//
//   const viewer = createViewer({ canvas, raysCanvas, labelsCanvas, assetBase, basisPath, sendInput, onHud, onStats, onMoved });
//   viewer.setWorld({ levelUrl, size, buildDate, branch }); viewer.applyInfo(info); viewer.applyView(view); ...
//   viewer.dispose();
import { createScene } from "./scene.js";
import { createAssets, freeObject } from "./assets.js";
import { createLayers } from "./layers.js";
import { createGround } from "./ground.js";
import { createPrefabs } from "./prefabs.js";
import { createBatches } from "./batches.js";
import { createPlayers, indexRig } from "./players.js";
import { createCreatures } from "./creatures.js";
import { createHeld } from "./held.js";
import { createEntities } from "./entities.js";
import { createWater } from "./water.js";
import { createTerrain } from "./terrain.js";
import { createTrees } from "./trees.js";
import { createPose } from "./pose.js";
import { createRays } from "./rays.js";
import { createRange } from "./range.js";
import { createControls } from "./controls.js";
import { createHud } from "./hud.js";
import { createWorldClient } from "./worldClient.js";

const LIVE = new Set(["subscribed", "simulated"]);
const MOVED_METRES = 50; // onMoved fires once the view is this far from where it last fired

export function createViewer(opts = {}) {
	if (!opts.canvas) throw new Error("createViewer: a canvas is required");
	const stats = { figures: 0, ghosts: 0, glows: 0, glbOk: 0, glbFail: 0, glbPending: 0, noPrefab: 0, entities: 0, mapPrefabs: 0, trees: 0, terrain: "none", err: "", renders: 0,
		// what changed in the scene, counted for the test harness: ground re-centred, map items added and dropped, tree
		// rebuilds, level-of-detail swaps, shadow box steps
		counts: { terrain: 0, mapAdds: 0, mapDrops: 0, treeBuilds: 0, lodSwaps: 0, shadowSteps: 0 } };
	const removers = [];
	// Shared state of one viewer. Each part is made by its own create*() and hung on here; parts reach each other
	// through it at call time, so the order below only matters for what a part needs while it is being made.
	const ctx = {
		opts, stats, disposed: false, dirty: true, shadowsStale: true, lodDirty: true, animateUntil: 0,
		status: "idle", controlFlags: 0, freeCam: false, world: null, buildDate: 0, biome: "temperate", view: null, body: null,
		mapLoad: { state: "none", loaded: 0, total: 0 },
		// invalidate: something in the scene changed, so the sun's shadows are drawn afresh as well. redraw: only the
		// view moved (or something that casts no shadow changed); the shadows already drawn still hold (scene.js aimSun).
		invalidate() { ctx.dirty = true; ctx.shadowsStale = true; if (stats.why) { const at = (new Error().stack.split("\n")[2] || "").trim(); stats.why[at] = (stats.why[at] || 0) + 1; } }, // (stats.why: a test can ask who keeps calling)
		redraw() { ctx.dirty = true; },
		// while not live, figures are only animated in short bursts after something changed
		wake(ms = 3000) { ctx.animateUntil = Math.max(ctx.animateUntil, performance.now() + ms); },
		isLive: () => LIVE.has(ctx.status),
		isDrone: () => (ctx.controlFlags & 1) !== 0, // the camera can be moved, not just turned
		listen(target, type, fn, o) { target.addEventListener(type, fn, o); removers.push(() => target.removeEventListener(type, fn, o)); },
	};
	const gfx = ctx.gfx = createScene(ctx);
	Object.assign(ctx, { renderer: gfx.renderer, scene: gfx.scene, camera: gfx.camera, Q: gfx.Q, SOFTWARE: gfx.SOFTWARE, gpuName: gfx.gpuName });
	ctx.assets = createAssets(ctx);
	ctx.layers = createLayers(ctx);
	ctx.ground = createGround(ctx);
	ctx.prefabTools = createPrefabs(ctx);
	ctx.batches = createBatches(ctx);
	ctx.players = createPlayers(ctx);
	ctx.creatures = createCreatures(ctx);
	ctx.held = createHeld(ctx);
	ctx.entities = createEntities(ctx);
	ctx.water = createWater(ctx);
	ctx.terrain = createTerrain(ctx);
	ctx.trees = createTrees(ctx);
	ctx.pose = createPose(ctx);
	ctx.rays = createRays(ctx);
	ctx.range = createRange(ctx);
	ctx.controls = createControls(ctx);
	ctx.hud = createHud(ctx);
	ctx.worldClient = createWorldClient({
		onProgress(loaded, total) { ctx.mapLoad = { state: "downloading", loaded, total }; if (loaded >= total) ctx.mapLoad.state = "reading"; },
		onReady(m) {
			ctx.mapLoad = { ...ctx.mapLoad, state: "ready" };
			if (ctx.world && !ctx.world.size) ctx.world.size = m.size;
			const v = ctx.view; if (v && !ctx.freeCam) ctx.terrain.ensureTerrain(v.pos[0], v.pos[2]);
		},
		onError(error) { ctx.mapLoad = { ...ctx.mapLoad, state: "error" }; if (!ctx.disposed) stats.err = "map: " + String(error).slice(0, 100); },
	});
	const { renderer, scene, camera, Q } = ctx, { entities, pose, controls, hud, rays } = ctx;

	// ---------------- frame loop ----------------
	let raf = 0, lastLod = 0, lastRender = 0, lastPanel = 0, lastTick = 0, lastFrame = 0, movedAt = null;
	// How smoothly the page itself runs, for the readout under the picture: frames a second, and the longest wait
	// between two frames in the last second (one long wait is a visible stutter even at a high average).
	let paceAt = 0, paceFrames = 0, paceWorst = 0, paceLast = 0;
	function pace(t) {
		if (paceLast) { const gap = t - paceLast; if (gap < 2000 && gap > paceWorst) paceWorst = gap; } // (longer than 2 s: the tab was in the background)
		paceLast = t; paceFrames++;
		if (t - paceAt < 1000) return;
		if (paceAt) { stats.fps = Math.round(paceFrames * 1000 / (t - paceAt)); stats.slowest = Math.round(paceWorst); }
		paceAt = t; paceFrames = 0; paceWorst = 0;
	}
	function checkMoved() { // tells the host when the view has gone somewhere new, in Rust coordinates
		if (!opts.onMoved || (!ctx.view && !ctx.freeCam)) return;
		const p = camera.position;
		if (movedAt && movedAt.distanceTo(p) < MOVED_METRES) return;
		movedAt = p.clone();
		opts.onMoved({ x: p.x, y: p.y, z: -p.z });
	}
	function frame(t) {
		raf = requestAnimationFrame(frame);
		pace(t);
		gfx.resize();
		// Players: live they are animated all the time; on a snapshot only for a moment after something changed.
		// At most 60 steps a second, so a fast screen does not redraw the whole scene more often than the motion needs.
		const now = performance.now(), due = now - lastTick >= 15.5, dt = !due ? 0 : lastTick ? Math.min(0.25, (now - lastTick) / 1000) : 0;
		if (due) lastTick = now;
		pose.followPose(now);
		if (due && (ctx.isLive() || now < ctx.animateUntil)) {
			let moving = false;
			for (const it of entities.items.values()) if (it.player || it.creatureDef) { try { if (it.player ? ctx.players.tickPlayer(it, dt, now) : ctx.creatures.tickCreature(it, dt, now)) moving = true; } catch (e) { stats.err = "animation: " + String(e.message || e).slice(0, 90); } }
			if (moving) ctx.invalidate();
		}
		if (ctx.freeCam) controls.flyMove(Math.min(0.1, (now - lastFrame) / 1000)); lastFrame = now;
		if (ctx.lodDirty && t - lastLod > 400) { lastLod = t; ctx.lodDirty = false; entities.refreshLods(); }
		if (ctx.dirty && t - lastRender >= Q.minInterval) {
			ctx.dirty = false; lastRender = t; stats.renders++;
			try { entities.updateGlows(); } catch (e) { stats.err = "glows: " + String(e.message || e).slice(0, 90); }
			if (!debug.stillWater) ctx.water.setTime(now / 1000); // (a test can hold the ripples still to compare two frames)
			gfx.aimSun(); ctx.batches.frame(now); renderer.render(scene, camera); hud.drawLabels();
		}
		rays.draw();
		if (t - lastPanel > 500) {
			lastPanel = t; rays.trackFarPlayers(); ctx.range.update(); hud.emit(now); hud.emitStats(); checkMoved();
		}
	}

	// ---------------- what the host calls ----------------
	function setWorld(w) {
		if (ctx.disposed || !w) return;
		ctx.buildDate = w.buildDate || 0;
		ctx.world = { size: w.size || (ctx.world && ctx.world.size) || 0, buildDate: ctx.buildDate, branch: w.branch || null, levelUrl: w.levelUrl };
		if (w.levelUrl && ctx.worldClient.load(w.levelUrl)) { ctx.mapLoad = { state: "downloading", loaded: 0, total: 0 }; ctx.terrain.reset(); ctx.ground.refresh(); }
	}
	function applyInfo(info) {
		if (ctx.disposed || !info) return;
		rays.setup(info);
		ctx.controlFlags = info.controlFlags || 0;
		hud.emit();
	}
	function applyView(v) {
		if (ctx.disposed || !v) return Promise.resolve();
		v.at = pose.viewTime(v);
		if (!v.clearOnly) pose.applyPose(v);
		return entities.applyEntities(v, false);
	}
	function setStatus(s) {
		if (ctx.disposed) return;
		if (LIVE.has(s) && s !== ctx.status) pose.restart(); // a new live session: start the clock and the camera path over
		ctx.status = s; hud.emit();
	}
	function addEntities(list, o = {}) {
		if (ctx.disposed || !list || !list.length) return Promise.resolve();
		return entities.applyEntities({ ents: list, removed: [], all: false, time: 0, at: performance.now() }, o.saved !== false);
	}
	function removeEntities(ids) { for (const id of ids || []) entities.removeItem(id); stats.entities = entities.items.size; }

	function dispose() {
		if (ctx.disposed) return;
		ctx.disposed = true;
		cancelAnimationFrame(raf);
		for (const r of removers) r();
		removers.length = 0;
		controls.dispose(); ctx.trees.dispose(); ctx.worldClient.dispose(); hud.clearLabels();
		ctx.batches.dispose();
		const seen = new Set();
		freeObject(scene, seen);
		for (const part of [entities, ctx.terrain, ctx.ground, ctx.water, ctx.range, rays, ctx.assets]) part.dispose();
		scene.clear();
		gfx.dispose();
	}

	// What window.__viewer was in the spike, for the test harness.
	const debug = {
		held: controls.held, poseSnaps: pose.poseSnaps, fly: controls.fly, lookFrom: controls.lookFrom, flyTo: controls.flyTo, setSpeed: controls.setSpeed,
		flight: () => ({ controlFlags: ctx.controlFlags, status: ctx.status, flightSpeed: pose.flightSpeed(), groundY: hud.groundY(), freeCam: ctx.freeCam, locked: controls.locked() }),
		indexRig, loadGlb: ctx.assets.loadGlb, clock: pose.clock, wake: ctx.wake, manifestRef: ctx.assets.manifestRef,
		renderer, scene, camera, items: entities.items, mapItems: entities.mapItems, stats, prefabs: ctx.assets.prefabs, Q, gpuName: ctx.gpuName, invalidate: ctx.invalidate,
		mapLoad: () => ctx.mapLoad, stillWater: false, batches: ctx.batches.counts, cull: ctx.batches.cull, layers: ctx.layers.counts,
	};

	raf = requestAnimationFrame(frame);
	return {
		setWorld, applyInfo, applyView, setStatus, addEntities, removeEntities,
		applyTrees: (msg) => { if (!ctx.disposed && msg) ctx.trees.applyTrees(msg); },
		applyRays: (msg) => { if (!ctx.disposed && msg) rays.applyRays(msg); },
		// The bot process knows where the character is on the map but not how high (it has no
		// terrain), so the height comes from the map here. Until it arrives the last one is kept.
		setBody: (body) => {
			if (!body) { ctx.body = null; return; }
			const known = ctx.body && typeof ctx.body.y === "number" ? ctx.body.y : 0;
			ctx.body = { ...body, y: typeof body.y === "number" ? body.y : known };
			if (typeof body.y !== "number" && ctx.world) ctx.worldClient.heightAt(body.x, body.z).then((g) => { if (ctx.body && ctx.body.x === body.x && ctx.body.z === body.z) ctx.body.y = Math.max(g, 0); }, () => {});
		},
		setFreeCam: (on) => controls.setFreeCam(on),
		lookFrom: controls.lookFrom, flyTo: controls.flyTo, setSpeed: controls.setSpeed,
		setLidar: (percent) => { rays.setLidar(+percent || 0); hud.emit(); },
		resize: () => gfx.resize(true),
		dispose, debug,
	};
}
