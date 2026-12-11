// What the host shows around the picture: the readout for what you are flying (onHud), the numbers for the side
// panel (onStats), and the name labels drawn on the labels canvas over the 3D view.
import * as THREE from "three";
import { RANGE } from "./range.js";

const K = (...k) => k.map((x) => `<kbd>${x}</kbd>`).join(" ");

export function createHud(ctx) {
	const { opts, camera } = ctx, stats = ctx.stats;
	let groundY = null, groundAsked = 0, lastHud = "";

	// ---- the readout on the picture: what you are flying, its numbers, and the keys for it
	function build(now) {
		const c = ctx.controls, view = ctx.view, body = ctx.body;
		const mode = ctx.freeCam ? "free" : ctx.isLive() && ctx.isDrone() ? "drone" : c.inControl() ? "turn" : null;
		const pointerLocked = c.locked(), speed = Math.round(c.fly.speed * 10) / 10;
		const hud = { mode, stat: "", keysHtml: "", warn: false, speed, pointerLocked, freeCam: ctx.freeCam, lidar: ctx.rays.lidar() };
		if (!mode) return hud;
		const mouse = pointerLocked ? `${K("Esc")} frees the mouse` : "click the picture to look with the mouse";
		if (mode === "free") {
			hud.stat = `Free cam · ${c.fly.speed.toFixed(0)} m/s${ctx.isLive() && ctx.controlFlags ? " · the real camera is not being steered meanwhile" : ""}`;
			hud.keysHtml = `${K("W", "A", "S", "D")} move · ${K("Space")} up · ${K("Shift")} or ${K("Ctrl")} down · ${mouse} · mouse wheel changes speed`;
		} else if (mode === "drone") {
			if (view && ctx.world && now - groundAsked > 700) { groundAsked = now; ctx.worldClient.heightAt(view.pos[0], view.pos[2]).then((g) => { groundY = Math.max(g, 0); }, () => {}); }
			const hgt = groundY === null || !view ? "?" : Math.max(0, view.pos[1] - groundY).toFixed(0);
			const far = body && view ? Math.hypot(view.pos[0] - body.x, view.pos[1] - body.y, view.pos[2] - body.z) : null;
			hud.warn = far !== null && far > RANGE * 0.8;
			hud.stat = `${hgt} m above ground · ${ctx.pose.flightSpeed().toFixed(0)} m/s${far !== null ? ` · ${far.toFixed(0)} of about ${RANGE} m from the bot owner's character` : ""}${hud.warn ? " · Turn back: at the red wall control ends and the drone drops" : ""}`;
			hud.keysHtml = `${K("W", "A", "S", "D")} fly · ${K("Space")} up · ${K("Shift")} or ${K("Ctrl")} down · ${K("Q", "E")} turn · ${mouse} · ${K("G")} drop cargo`;
		} else {
			hud.stat = "Turning camera";
			hud.keysHtml = `${mouse} · ${K("&larr;", "&rarr;", "&uarr;", "&darr;")} turn it`;
		}
		return hud;
	}
	function emit(now = performance.now()) { // only when something in it changed
		if (ctx.disposed) return;
		const hud = build(now), key = JSON.stringify(hud);
		if (key === lastHud) return;
		lastHud = key;
		if (opts.onHud) opts.onHud(hud);
	}

	// ---- the side panel's numbers
	function emitStats() {
		if (!opts.onStats || ctx.disposed) return;
		const info = ctx.renderer.info.render, items = ctx.entities.items;
		let players = 0; for (const it of items.values()) if (it.player) players++;
		opts.onStats({
			entities: stats.entities, mapPrefabs: stats.mapPrefabs, trees: stats.trees, players, figures: stats.figures, ghosts: stats.ghosts, glows: stats.glows || 0,
			models: { ok: stats.glbOk, pending: stats.glbPending, failed: stats.glbFail }, noPrefab: stats.noPrefab,
			terrain: stats.terrain, map: { ...ctx.mapLoad }, draws: info.calls, triangles: info.triangles, renders: stats.renders, err: stats.err,
			fps: stats.fps || 0, slowest: stats.slowest || 0,
			gpu: ctx.gpuName, software: ctx.SOFTWARE, hasScene: items.size > 0 || ctx.terrain.hasGround(),
		});
	}

	// ---- name labels over the picture
	const labels = opts.labelsCanvas || null, lctx = labels ? labels.getContext("2d") : null;
	const tmp = new THREE.Vector3();
	let labelled = true; // something may be on the labels canvas
	function drawLabels() {
		if (!lctx) return;
		if (labels.width !== labels.clientWidth || labels.height !== labels.clientHeight) { labels.width = labels.clientWidth; labels.height = labels.clientHeight; }
		let any = ctx.rays.ghosts.length > 0; if (!any) for (const it of ctx.entities.items.values()) if (it.player) { any = true; break; }
		if (!any && !labelled) return; // nothing to draw and nothing to wipe: leave the canvas alone
		labelled = any;
		lctx.clearRect(0, 0, labels.width, labels.height);
		lctx.font = "600 13px Inter, system-ui, sans-serif"; lctx.textAlign = "center";
		for (const it of ctx.entities.items.values()) {
			if (!it.player) continue;
			tmp.copy(it.group.position); tmp.y += 2.0; const dist = tmp.distanceTo(camera.position); tmp.project(camera);
			if (tmp.z > 1 || Math.abs(tmp.x) > 1.1 || Math.abs(tmp.y) > 1.1) continue;
			const x = (tmp.x + 1) / 2 * labels.width, y = (1 - tmp.y) / 2 * labels.height, text = `${it.name || "player"} · ${dist.toFixed(0)}m`;
			lctx.fillStyle = "rgba(0,0,0,0.55)"; const w = lctx.measureText(text).width + 10; lctx.fillRect(x - w / 2, y - 15, w, 19);
			lctx.fillStyle = "#fff"; lctx.fillText(text, x, y);
		}
		for (const g of ctx.rays.ghosts) {
			tmp.copy(g.pos); tmp.y += 2.0; const dist = g.pos.distanceTo(ctx.pose.real.pos); tmp.project(camera);
			if (tmp.z > 1 || Math.abs(tmp.x) > 1.1 || Math.abs(tmp.y) > 1.1) continue;
			const x = (tmp.x + 1) / 2 * labels.width, y = (1 - tmp.y) / 2 * labels.height, text = `player · ${dist.toFixed(0)}m from camera`;
			lctx.fillStyle = "rgba(120,30,0,0.7)"; const w = lctx.measureText(text).width + 10; lctx.fillRect(x - w / 2, y - 15, w, 19);
			lctx.fillStyle = "#fff"; lctx.fillText(text, x, y);
		}
	}
	function clearLabels() { if (lctx) lctx.clearRect(0, 0, labels.width, labels.height); }
	return { emit, emitStats, drawLabels, clearLabels, groundY: () => groundY };
}
