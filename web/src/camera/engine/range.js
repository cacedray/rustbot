// How far the drone may go: a red wall in the world at the limit, around the sleeping character.
import * as THREE from "three";

export const RANGE = 600; // metres from the sleeping character at which this server cut the drone (the game's default is 750)

function ringTexture() {
	const c = document.createElement("canvas"); c.width = 64; c.height = 256;
	const x = c.getContext("2d"), g = x.createLinearGradient(0, 0, 0, 256);
	g.addColorStop(0, "rgba(255,60,46,0)"); g.addColorStop(0.75, "rgba(255,60,46,0.30)"); g.addColorStop(1, "rgba(255,60,46,0.55)");
	x.fillStyle = g; x.fillRect(0, 0, 64, 256); x.fillStyle = "rgba(255,255,255,0.35)"; x.fillRect(0, 0, 6, 256);
	const t = new THREE.CanvasTexture(c); t.wrapS = THREE.RepeatWrapping; t.repeat.set(180, 1); return t;
}

export function createRange(ctx) {
	const tex = ringTexture();
	const ring = new THREE.Mesh(new THREE.CylinderGeometry(RANGE, RANGE, 420, 180, 1, true), new THREE.MeshBasicMaterial({ map: tex, transparent: true, side: THREE.DoubleSide, depthWrite: false, fog: false }));
	ring.visible = false; ring.renderOrder = 4; ctx.scene.add(ring);
	function update() { // faint from afar, solid as the drone comes up to it: it should warn, not paint the whole view red
		const body = ctx.body, view = ctx.view;
		const on = !!body && ctx.isLive() && ctx.isDrone();
		if (on) {
			ring.position.set(body.x, body.y + 200, -body.z);
			const toWall = view ? Math.abs(RANGE - Math.hypot(view.pos[0] - body.x, view.pos[2] - body.z)) : RANGE;
			const o = Math.max(0.12, Math.min(1, 1 - toWall / 260));
			if (Math.abs(ring.material.opacity - o) > 0.02) { ring.material.opacity = o; ctx.invalidate(); }
		}
		if (ring.visible !== on) { ring.visible = on; ctx.invalidate(); }
	}
	function dispose() { ring.geometry.dispose(); ring.material.dispose(); tex.dispose(); }
	return { update, dispose };
}
