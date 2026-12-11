// The view camera: where the real Rust+ camera is, played back a moment late so it glides between the game's updates
// instead of jumping. The free cam leaves this alone; turning it off snaps back to the real camera.
import * as THREE from "three";

export function createPose(ctx) {
	const { camera } = ctx;
	// ---------------- the game's clock ----------------
	const clock = { diff: -Infinity, interval: 150, last: 0 }; // game time (ms) -> this page's clock
	function viewTime(v) { // when this update happened, on this page's clock
		const now = performance.now();
		if (!v.time) return now;
		const ms = v.time * 1000;
		if (clock.last) clock.interval += (Math.min(1000, ms - clock.last) - clock.interval) * 0.1;
		clock.last = ms;
		clock.diff = Math.max(clock.diff, ms - now);
		return ms - clock.diff;
	}
	const renderDelay = () => Math.min(500, Math.max(120, clock.interval * 1.5 + 40));

	const real = { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), fov: 65, ok: false }; // the real camera, whatever the free cam is doing
	let poseKey = "", realKey = "", flightSpeed = 0;
	const poseSnaps = []; // { time, pos, quat, fov }
	function pushPoseSnap(v) {
		const pos = new THREE.Vector3(v.pos[0], v.pos[1], -v.pos[2]), quat = new THREE.Quaternion().setFromEuler(new THREE.Euler(-v.rot[0], -v.rot[1], v.rot[2], "YXZ")), last = poseSnaps[poseSnaps.length - 1];
		if (last && last.pos.distanceToSquared(pos) < 1e-8 && last.quat.angleTo(quat) < 1e-5 && last.fov === v.fov) return;
		if (last && v.at - last.time > Math.max(250, 2 * renderDelay())) poseSnaps.push({ ...last, time: v.at - 100 });
		poseSnaps.push({ time: v.at, pos, quat, fov: v.fov });
		if (poseSnaps.length > 32) poseSnaps.splice(0, poseSnaps.length - 32);
	}
	const _cp = new THREE.Vector3(), _cq = new THREE.Quaternion();
	function followPose(now) { // called every frame: put the view camera where the real one was a moment ago
		if (poseSnaps.length < 2) { flightSpeed = 0; return; }
		const t = now - renderDelay();
		let hi = poseSnaps.length - 1;
		for (let i = 0; i < poseSnaps.length; i++) if (poseSnaps[i].time > t) { hi = i; break; }
		const b = poseSnaps[hi], a = poseSnaps[Math.max(0, hi - 1)], f = b.time > a.time ? Math.min(1, Math.max(0, (t - a.time) / (b.time - a.time))) : 1;
		flightSpeed = b.time > a.time && t >= a.time && t <= b.time ? a.pos.distanceTo(b.pos) / ((b.time - a.time) / 1000) : 0;
		if (!ctx.freeCam) {
			_cp.lerpVectors(a.pos, b.pos, f); _cq.slerpQuaternions(a.quat, b.quat, f);
			const fov = a.fov + (b.fov - a.fov) * f;
			if (!camera.position.equals(_cp) || camera.quaternion.angleTo(_cq) > 1e-6 || Math.abs(camera.fov - fov) > 0.01) {
				camera.position.copy(_cp); camera.quaternion.copy(_cq);
				if (Math.abs(camera.fov - fov) > 0.01) { camera.fov = fov; camera.updateProjectionMatrix(); }
				ctx.lodDirty = true; ctx.invalidate();
			}
		}
		if (now - poseSnaps[poseSnaps.length - 1].time > 2000) poseSnaps.splice(0, poseSnaps.length - 1);
	}
	// v: one view message with v.at already set. The view's hour is ignored: it is always midday here.
	function applyPose(v) {
		if (v.time && v.at) pushPoseSnap(v); else { if (poseSnaps.length) poseKey = ""; poseSnaps.length = 0; } // a still picture again: jump straight to it
		ctx.view = v;
		real.pos.set(v.pos[0], v.pos[1], -v.pos[2]); real.quat.setFromEuler(new THREE.Euler(-v.rot[0], -v.rot[1], v.rot[2], "YXZ")); real.fov = v.fov; real.ok = true;
		const key = `${v.pos.map((x) => x.toFixed(3))}|${v.rot.map((x) => x.toFixed(4))}|${v.fov}`;
		if (key !== realKey) { realKey = key; ctx.rays.clearSeen(); }
		if (!ctx.freeCam && key !== poseKey && poseSnaps.length < 2) { // otherwise followPose moves it
			poseKey = key;
			camera.position.set(v.pos[0], v.pos[1], -v.pos[2]);
			camera.quaternion.setFromEuler(new THREE.Euler(-v.rot[0], -v.rot[1], v.rot[2], "YXZ")); // camera angles arrive in radians
			if (Math.abs(camera.fov - v.fov) > 0.01) { camera.fov = v.fov; camera.updateProjectionMatrix(); }
			ctx.lodDirty = true; ctx.invalidate();
		}
		if (ctx.world && !ctx.freeCam) ctx.terrain.ensureTerrain(v.pos[0], v.pos[2]);
		ctx.trees.followCamera();
	}
	function backToReal() { if (ctx.view) { poseKey = ""; applyPose(ctx.view); } } // the free cam was turned off
	function restart() { clock.diff = -Infinity; clock.last = 0; poseSnaps.length = 0; } // a new live session: its clock starts over
	return { clock, viewTime, renderDelay, real, poseSnaps, followPose, applyPose, backToReal, restart, flightSpeed: () => flightSpeed };
}
