// ---------------- flying: your own free camera, a drone, or a turning camera ----------------
// One set of keys everywhere: W A S D, Space up, Shift or Ctrl down, and the mouse looks around from where you are
// (click the picture to catch the mouse, Esc lets it go; dragging works too).
//  - free cam: moves this page's own view, nothing is sent to the game
//  - drone: Rust reads the same thing it reads from a player at a computer station: buttons held plus a mouse movement.
//    Sprint = up, duck = down, mouse x turns it, mouse y tilts its camera, fire drops its cargo. The game lets go of held
//    buttons after 1.5 s without news, so they are resent 10 times a second.
//  - turning camera: mouse only
import * as THREE from "three";

const DEG = Math.PI / 180;
export const AXIS = { KeyW: [0, 1], KeyS: [0, -1], KeyD: [1, 1], KeyA: [1, -1], Space: [2, 1], ShiftLeft: [2, -1], ShiftRight: [2, -1], ControlLeft: [2, -1], ControlRight: [2, -1], KeyC: [2, -1] }; // [0 forward, 1 right, 2 up] and which way
export const LOOK = { KeyQ: [-1, 0], KeyE: [1, 0], ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
export const BTN = { FORWARD: 2, BACKWARD: 4, LEFT: 8, RIGHT: 16, DOWN: 64, UP: 128, FIRE: 1024 };
export const SPEED = { min: 5, max: 400, start: 40 }; // free cam, metres a second

export function createControls(ctx) {
	const canvas = ctx.opts.canvas, camera = ctx.camera;
	const held = new Set();
	let pending = [0, 0], sentEmpty = true, fireOnce = false;
	const locked = () => document.pointerLockElement === canvas;
	const inControl = () => ctx.isLive() && !ctx.freeCam && ctx.controlFlags !== 0;
	const canLook = () => ctx.freeCam || inControl();
	function axes() { const a = [0, 0, 0]; for (const k of held) { const m = AXIS[k]; if (m) a[m[0]] += m[1]; } return a.map(Math.sign); }
	function lookKeys() { let x = 0, y = 0; for (const k of held) { const t = LOOK[k]; if (t) { x += t[0]; y += t[1]; } } return [x, y]; }

	// ---- free cam: a first-person view you fly yourself
	const fly = { yaw: 0, pitch: 0, speed: SPEED.start };
	const _v1 = new THREE.Vector3(), _v2 = new THREE.Vector3();
	function flyFacing() { const e = new THREE.Euler().setFromQuaternion(camera.quaternion, "YXZ"); fly.yaw = e.y; fly.pitch = Math.max(-1.55, Math.min(1.55, e.x)); camera.quaternion.setFromEuler(new THREE.Euler(fly.pitch, fly.yaw, 0, "YXZ")); }
	function flyTurn(dx, dy) { // the view turns about itself, like a player's head
		fly.yaw -= dx * 0.0023; fly.pitch = Math.max(-1.55, Math.min(1.55, fly.pitch - dy * 0.0023));
		camera.quaternion.setFromEuler(new THREE.Euler(fly.pitch, fly.yaw, 0, "YXZ")); ctx.lodDirty = true; ctx.invalidate();
	}
	function flyMove(dt) {
		if (!dt) return;
		const [lx, ly] = lookKeys();
		if (lx || ly) flyTurn(lx * 650 * dt, -ly * 450 * dt);
		const [f, r, u] = axes();
		if (!f && !r && !u) return;
		_v1.set(0, 0, -1).applyQuaternion(camera.quaternion).multiplyScalar(f).add(_v2.set(1, 0, 0).applyQuaternion(camera.quaternion).multiplyScalar(r));
		if (_v1.lengthSq() > 0) _v1.normalize();
		_v1.y += u;
		camera.position.addScaledVector(_v1, fly.speed * dt); ctx.lodDirty = true; ctx.invalidate();
		ctx.terrain.ensureTerrain(camera.position.x, -camera.position.z); // the detailed ground follows you
		ctx.trees.followCamera(); // and so do the trees
	}
	function setFreeCam(on) {
		on = !!on;
		if (on === ctx.freeCam) return;
		ctx.freeCam = on; held.clear();
		if (on) { flyFacing(); if (ctx.rays.lidar() > 0) ctx.rays.setLidar(0); }
		else ctx.pose.backToReal();
		if (!canLook() && locked()) document.exitPointerLock();
		ctx.invalidate(); ctx.hud.emit();
	}
	// p, t in three.js coordinates (z is the negated Rust z)
	function lookFrom(p, t) { setFreeCam(true); camera.position.set(p[0], p[1], p[2]); camera.lookAt(t[0], t[1], t[2]); flyFacing(); ctx.lodDirty = true; ctx.invalidate(); ctx.terrain.ensureTerrain(p[0], -p[2]); ctx.trees.followCamera(); }
	// x, z in Rust coordinates: about 40 m above the ground (or the sea) there, looking down at 35 degrees, facing the
	// way the view already faces.
	async function flyTo(x, z) {
		// Without a readable map there is no ground to ask about: go there anyway, at sea level.
		let ground = 0;
		try { ground = Math.max(await ctx.worldClient.heightAt(x, z), 0); } catch { ground = 0; }
		if (ctx.disposed) return;
		setFreeCam(true);
		camera.position.set(x, ground + 40, -z);
		fly.pitch = -35 * DEG; camera.quaternion.setFromEuler(new THREE.Euler(fly.pitch, fly.yaw, 0, "YXZ"));
		ctx.lodDirty = true; ctx.invalidate(); ctx.terrain.ensureTerrain(x, z); ctx.trees.followCamera();
	}
	function setSpeed(mps) { const s = Math.max(SPEED.min, Math.min(SPEED.max, +mps || SPEED.start)); if (s !== fly.speed) { fly.speed = s; ctx.hud.emit(); } }

	// ---- drone and turning camera: inputs to the game
	const send = (b, x, y) => { if (ctx.opts.sendInput) try { ctx.opts.sendInput(b, x, y); } catch (e) { ctx.stats.err = "input: " + String(e.message || e).slice(0, 90); } };
	const inputTimer = setInterval(() => {
		if (!inControl()) { if (!sentEmpty && ctx.isLive()) { send(0, 0, 0); sentEmpty = true; } pending = [0, 0]; fireOnce = false; return; }
		const drone = ctx.isDrone();
		let buttons = 0;
		if (drone) { const [f, r, u] = axes(); buttons = (f > 0 ? BTN.FORWARD : f < 0 ? BTN.BACKWARD : 0) | (r > 0 ? BTN.RIGHT : r < 0 ? BTN.LEFT : 0) | (u > 0 ? BTN.UP : u < 0 ? BTN.DOWN : 0); }
		if (fireOnce) { buttons |= BTN.FIRE; fireOnce = false; }
		// same scale as the phone app: a full stick is 1, and a drone's turn input is multiplied by 3.2
		const [jx, jy] = lookKeys(), x = (jx * (drone ? 1 : 0.4) + pending[0]) * (drone ? 3.2 : 1), y = jy * (drone ? 0.5 : 0.3) + pending[1];
		pending = [0, 0];
		const empty = buttons === 0 && x === 0 && y === 0;
		if (empty && sentEmpty) return;
		send(buttons, +x.toFixed(3), +y.toFixed(3)); sentEmpty = empty;
	}, 100);

	// ---- keys and mouse
	ctx.listen(canvas, "wheel", (e) => { if (!ctx.freeCam) return; e.preventDefault(); setSpeed(fly.speed * (e.deltaY < 0 ? 1.2 : 1 / 1.2)); }, { passive: false });
	ctx.listen(window, "keydown", (e) => {
		if (e.code === "Escape" && locked()) { document.exitPointerLock(); return; }
		if (!canLook() || e.altKey || e.metaKey || (e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName))) return;
		if (document.activeElement && document.activeElement.tagName === "BUTTON") document.activeElement.blur(); // Space must fly, not press the last clicked button
		if (((ctx.freeCam || ctx.isDrone()) && AXIS[e.code]) || LOOK[e.code]) { held.add(e.code); e.preventDefault(); }
		else if (e.code === "KeyG" && !ctx.freeCam && ctx.isDrone() && !e.repeat) { fireOnce = true; e.preventDefault(); }
	});
	ctx.listen(window, "keyup", (e) => { held.delete(e.code); });
	ctx.listen(window, "blur", () => held.clear()); // tabbing away must not leave anything flying on
	// Ctrl is "down", and Ctrl+W closes a browser tab: at least ask first while something is being flown.
	ctx.listen(window, "beforeunload", (e) => { if (ctx.status === "subscribed" || ctx.freeCam) { e.preventDefault(); e.returnValue = ""; } });
	let drag = null, dragged = 0;
	// A plain click catches the mouse; a drag just looks around and lets go again.
	ctx.listen(canvas, "click", () => { if (dragged < 5 && canLook() && !locked() && canvas.requestPointerLock) { const p = canvas.requestPointerLock(); if (p && p.catch) p.catch(() => {}); } });
	ctx.listen(canvas, "mousedown", (e) => { if (canLook()) { drag = [e.clientX, e.clientY]; dragged = 0; } });
	ctx.listen(window, "mouseup", () => { drag = null; });
	ctx.listen(window, "mousemove", (e) => {
		const isLocked = locked();
		if (!canLook() || (!isLocked && !drag)) return;
		const dx = isLocked ? e.movementX : e.clientX - drag[0], dy = isLocked ? e.movementY : e.clientY - drag[1];
		if (!isLocked) { drag = [e.clientX, e.clientY]; dragged += Math.abs(dx) + Math.abs(dy); }
		if (ctx.freeCam) flyTurn(dx, dy);
		else { pending[0] += dx * 0.03; pending[1] += -dy * 0.03; } // one input unit turns a camera about four degrees, so the mouse is scaled right down
	});
	ctx.listen(document, "pointerlockchange", () => { held.clear(); drag = null; ctx.hud.emit(); });

	function dispose() { clearInterval(inputTimer); held.clear(); if (locked()) document.exitPointerLock(); }
	return { held, fly, flyMove, setFreeCam, lookFrom, flyTo, setSpeed, inControl, locked, dispose };
}
