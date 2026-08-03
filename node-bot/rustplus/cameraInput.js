"use strict";

// Pure helpers behind the Rust+ camera PoC. The stateful half — subscriptions,
// frame buffers, expiry timers — lives in gm/CameraHub.js.
//
// The one thing to understand before reading this: a Rust+ camera is NOT a video
// stream. `AppCameraRays` carries a raycast buffer (distance, alignment, material
// per sample) and the CLIENT reconstructs the picture from it. Quality is owned by
// `camerarenderer.*` convars on the GAME SERVER — measured on staging build
// 24539218: width/height 320x180, samplesperrender 3000, renderinterval 0.05 (20Hz),
// verticalfov 65, farplane 250. So there is no client-side quality knob: on a server
// we don't run, we get whatever that server is configured for.

// Mirrors Camera.Buttons in @liamcottle/rustplus.js. Re-declared rather than
// imported so the mapping is testable without the library and without a live
// socket, and so the web can speak names instead of a magic bitmask.
const BUTTONS = {
	NONE: 0,
	FORWARD: 2,
	BACKWARD: 4,
	LEFT: 8,
	RIGHT: 16,
	JUMP: 32,
	DUCK: 64,
	SPRINT: 128,
	USE: 256,
	FIRE_PRIMARY: 1024,
	FIRE_SECONDARY: 2048,
	RELOAD: 8192,
	FIRE_THIRD: 134217728,
};

// Mirrors Camera.ControlFlags. The server answers these in AppCameraInfo and they
// are the only way to tell what we are actually looking through: a fixed CCTV
// camera reports neither movement nor mouse, a drone reports both, an auto turret
// reports CROSSHAIR.
const CONTROL_FLAGS = {
	MOVEMENT: 1,
	MOUSE: 2,
	SPRINT_AND_DUCK: 4,
	FIRE: 8,
	RELOAD: 16,
	CROSSHAIR: 32,
};

// Rust's own client clamps look deltas. An unclamped one straight from a browser
// drag is easily thousands of pixels, which spins the camera through several
// rotations for one flick.
const MAX_MOUSE_DELTA = 50;

// Every cameraInput is its own AppRequest and costs a Rust+ token out of the same
// per-player bucket the marker + team polls already run at ~44% of (apiLedger.js).
// A raw mousemove handler would drain it in seconds, so sends are rate limited and
// deltas coalesce in between.
const MIN_INPUT_GAP_MS = 100;

// No frame read and no input for this long means nobody is watching. Dropping the
// subscription matters: while subscribed the server streams rays at 20Hz and the
// library re-subscribes every 10s, forever, on that same shared budget.
const IDLE_TIMEOUT_MS = 20000;

/** Button names (case-insensitive) -> the bitmask Rust+ expects. Unknown names are
 *  ignored rather than throwing: this is fed straight from a query string. */
function buttonsFromNames(names) {
	if (!Array.isArray(names)) return 0;
	let mask = 0;
	for (const name of names) {
		if (typeof name !== "string") continue;
		const bit = BUTTONS[name.trim().toUpperCase()];
		if (typeof bit === "number") mask |= bit;
	}
	return mask;
}

/** AppCameraInfo.controlFlags -> what this camera actually lets us do. `kind` is
 *  deliberately vague about "drone": all the protocol tells us is that the thing
 *  moves, and a mobile camera could be something else entirely. */
function describeControlFlags(flags) {
	const bits = Number.isFinite(flags) ? flags : 0;
	const has = (bit) => (bits & bit) === bit;
	const canMove = has(CONTROL_FLAGS.MOVEMENT);
	const crosshair = has(CONTROL_FLAGS.CROSSHAIR);
	return {
		raw: bits,
		canMove,
		canLook: has(CONTROL_FLAGS.MOUSE),
		canSprintDuck: has(CONTROL_FLAGS.SPRINT_AND_DUCK),
		canFire: has(CONTROL_FLAGS.FIRE),
		canReload: has(CONTROL_FLAGS.RELOAD),
		crosshair,
		kind: crosshair ? "turret" : canMove ? "mobile" : "static",
	};
}

/** Clamp one mouse axis. Non-numbers become 0 — the browser is an untrusted caller. */
function clampDelta(value, limit = MAX_MOUSE_DELTA) {
	if (!Number.isFinite(value)) return 0;
	const bound = Math.abs(limit);
	return Math.max(-bound, Math.min(bound, value));
}

/** True once the session has gone untouched for `idleMs`. A never-touched session
 *  (lastActivityAt null) counts as expired so a failed subscribe cannot leak. */
function shouldExpire(lastActivityAt, now, idleMs = IDLE_TIMEOUT_MS) {
	if (!Number.isFinite(lastActivityAt)) return true;
	return now - lastActivityAt >= idleMs;
}

/** Token-budget gate for cameraInput. First send is always allowed. */
function allowInput(lastInputAt, now, minGapMs = MIN_INPUT_GAP_MS) {
	if (!Number.isFinite(lastInputAt)) return true;
	return now - lastInputAt >= minGapMs;
}

// Errors that mean the SERVER no longer has our session, so our side is stale and
// must stop rather than keep sending. Found live 2026-08-03: raising
// `camerarenderer.samplesperrender` past its valid range made the game server's
// CameraRenderer throw mid-render and leave a task allocated, which killed the
// camera session — and the bot went on posting input at ~12/s, each one a refused
// AppRequest still costing a Rust+ token, because nothing told it to stop.
const SESSION_DEAD_ERRORS = new Set(["no_camera", "not_found", "access_denied", "player_online"]);

/** True when a Rust+ error means the subscription is gone server-side. */
function isSessionDead(error) {
	if (typeof error !== "string") return false;
	return SESSION_DEAD_ERRORS.has(error.trim().toLowerCase());
}

// Frames arrive at the server's renderinterval (20Hz by default) and the decoder
// needs 11 broadcasts for its first picture, so ~1s of nothing is normal at the
// start. Well past that, silence means the render pipeline stopped.
const STALL_AFTER_MS = 8000;

/**
 * Has a subscribed session gone quiet? Measured from the last frame, or from the
 * subscribe if none ever arrived (so a camera that never renders is reported too).
 */
function isStalled(lastFrameAt, subscribedAt, now, stallMs = STALL_AFTER_MS) {
	const since = Number.isFinite(lastFrameAt) ? lastFrameAt : subscribedAt;
	if (!Number.isFinite(since)) return false;
	return now - since >= stallMs;
}

module.exports = {
	BUTTONS,
	CONTROL_FLAGS,
	MAX_MOUSE_DELTA,
	MIN_INPUT_GAP_MS,
	IDLE_TIMEOUT_MS,
	STALL_AFTER_MS,
	SESSION_DEAD_ERRORS,
	buttonsFromNames,
	describeControlFlags,
	clampDelta,
	shouldExpire,
	allowInput,
	isSessionDead,
	isStalled,
};
