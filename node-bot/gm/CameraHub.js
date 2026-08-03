"use strict";

const { makeLog } = require("../util/log.js");
const {
	buttonsFromNames,
	describeControlFlags,
	clampDelta,
	shouldExpire,
	allowInput,
	isSessionDead,
	isStalled,
	IDLE_TIMEOUT_MS,
	MIN_INPUT_GAP_MS,
} = require("../rustplus/cameraInput.js");

const log = makeLog("camera");

// How often idle sessions are swept. Only has to be well under IDLE_TIMEOUT_MS.
const SWEEP_MS = 5000;

// PROOF OF CONCEPT (2026-08-03). Not wired into the dashboard on purpose — it
// lives behind its own /camtest page so we can find out whether Rust+ cameras are
// worth a product surface before rearranging anything users depend on.
//
// What this is: Rust+ exposes CCTV cameras, PTZ cameras, drones and auto turrets
// through cameraSubscribe/cameraInput, and streams AppCameraRays broadcasts back.
// Those rays are NOT video — see rustplus/cameraInput.js for what they actually
// carry and who owns the quality knobs.
//
// Two hard limits from the protocol, both load-bearing here:
//  1. `cameraUnsubscribe` takes no id, so a connection can hold exactly ONE camera
//     subscription. One session per bot, and subscribing to a second camera has to
//     tear the first one down.
//  2. Every request costs a Rust+ token out of the same per-player bucket the
//     marker and team polls already run at ~44% of (apiLedger.js). Hence the input
//     rate limit and the idle timeout — a forgotten browser tab must not sit there
//     re-subscribing every 10s forever.
class CameraHub {
	constructor(botManager) {
		this.botManager = botManager;
		// botId -> session. A session is only ever created by subscribe().
		this.sessions = new Map();
		// botId -> { camera, rustplus }. The library's Camera attaches a permanent
		// listener to rustplus's 'message' event in its constructor and offers no
		// way to detach it, so building one per subscribe would pile up listeners on
		// a long-lived socket. `identifier` is only read inside _subscribe(), so ONE
		// Camera per bot can be re-pointed at a different id instead. Keyed by the
		// rustplus instance too: RustPlusBot rebuilds it on every reconnect, and a
		// Camera bound to the old one would talk to a dead socket.
		this.cameras = new Map();
		this.sweeper = null;
	}

	_bot(botId) {
		const bot = this.botManager?.runningServers?.[botId];
		if (!bot) return { error: "bot is not running" };
		if (bot.pairingRejected) return { error: "this server refuses the bot's Rust+ pairing" };
		if (!bot.rustplus || !bot.rustplus.websocket || !bot.rustplus.isConnected()) {
			return { error: "bot is not connected to the game server" };
		}
		return { bot };
	}

	// One Camera per bot, re-pointed rather than rebuilt. See this.cameras.
	_cameraFor(botId, bot) {
		const cached = this.cameras.get(botId);
		if (cached && cached.rustplus === bot.rustplus) return cached.camera;

		const camera = bot.rustplus.getCamera("");
		camera.on("render", (png) => {
			const session = this.sessions.get(botId);
			// A render can land after unsubscribe, or for a camera we have already
			// moved off; both are stale and must not overwrite a live frame.
			if (!session || session.camera !== camera) return;
			session.frame = png;
			session.frameSeq += 1;
			session.framesRendered += 1;
			session.lastFrameAt = Date.now();
		});
		this.cameras.set(botId, { camera, rustplus: bot.rustplus });
		return camera;
	}

	_startSweeper() {
		if (this.sweeper) return;
		this.sweeper = setInterval(() => this._sweep(), SWEEP_MS);
		// Never hold the process open for a camera nobody is watching.
		if (typeof this.sweeper.unref === "function") this.sweeper.unref();
	}

	_sweep(now = Date.now()) {
		for (const [botId, session] of [...this.sessions]) {
			if (shouldExpire(session.lastActivityAt, now)) {
				void this.unsubscribe(botId, "idle");
			}
		}
		if (this.sessions.size === 0 && this.sweeper) {
			clearInterval(this.sweeper);
			this.sweeper = null;
		}
	}

	/** Subscribe this bot to `cameraId`. Replaces any camera it was already on. */
	async subscribe(botId, cameraId) {
		const id = typeof cameraId === "string" ? cameraId.trim() : "";
		if (!id) return { ok: false, error: "cameraId required" };

		const { bot, error } = this._bot(botId);
		if (error) return { ok: false, error };

		// One subscription per connection (see the class comment).
		if (this.sessions.has(botId)) await this.unsubscribe(botId, "replaced");

		const camera = this._cameraFor(botId, bot);
		camera.identifier = id;

		const now = Date.now();
		const session = {
			botId,
			cameraId: id,
			camera,
			info: null,
			frame: null,
			frameSeq: 0,
			framesRendered: 0,
			subscribedAt: now,
			lastActivityAt: now,
			lastInputAt: null,
			lastFrameAt: null,
		};
		this.sessions.set(botId, session);

		try {
			await camera.subscribe();
		} catch (err) {
			this.sessions.delete(botId);
			// Rust+ answers a bad identifier with an error rather than silence, and
			// that message is the whole diagnosis ("not_found" = no such camera id).
			const detail = err?.error || err?.message || String(err);
			log.warn(`camera subscribe failed for bot ${botId} (${id}): ${detail}`);
			return { ok: false, error: detail };
		}

		session.info = camera.cameraSubscribeInfo || null;
		this._startSweeper();
		log.info(`bot ${botId} subscribed to camera ${id}`);
		return { ok: true, ...this.status(botId) };
	}

	/** Latest rendered PNG, or null if none has been produced yet. Counts as activity. */
	getFrame(botId) {
		const session = this.sessions.get(botId);
		if (!session) return { ok: false, error: "not subscribed" };
		session.lastActivityAt = Date.now();
		if (!session.frame) return { ok: false, error: "no frame yet", pending: true };
		return { ok: true, png: session.frame, seq: session.frameSeq };
	}

	/**
	 * Send movement/look to the camera. `buttons` is an array of names
	 * (rustplus/cameraInput.js BUTTONS). Rate limited — a refused send is reported
	 * as throttled rather than as a failure, since the caller is a UI loop.
	 */
	async input(botId, { buttons, x, y } = {}) {
		const session = this.sessions.get(botId);
		if (!session) return { ok: false, error: "not subscribed" };

		const { error } = this._bot(botId);
		if (error) return { ok: false, error };

		const now = Date.now();
		session.lastActivityAt = now;
		if (!allowInput(session.lastInputAt, now)) {
			return { ok: true, throttled: true, minGapMs: MIN_INPUT_GAP_MS };
		}
		session.lastInputAt = now;

		try {
			await session.camera.move(buttonsFromNames(buttons), clampDelta(x), clampDelta(y));
			return { ok: true, throttled: false };
		} catch (err) {
			const detail = err?.error || err?.message || String(err);
			// The server has forgotten this subscription, so our side is stale. Drop
			// it instead of carrying on: without this the page keeps reporting a live
			// camera and the pump re-sends at ~10/s, each a refused AppRequest that
			// still spends a Rust+ token. Seen for real on 2026-08-03 when a bad
			// camerarenderer convar killed the game server's renderer.
			if (isSessionDead(detail)) {
				log.warn(`camera session for bot ${botId} is gone server-side (${detail}), dropping it`);
				await this.unsubscribe(botId, `server said ${detail}`);
				return { ok: false, error: detail, sessionDead: true };
			}
			log.warn(`camera input failed for bot ${botId}: ${detail}`);
			return { ok: false, error: detail };
		}
	}

	async unsubscribe(botId, reason = "requested") {
		const session = this.sessions.get(botId);
		if (!session) return { ok: true, alreadyOff: true };
		this.sessions.delete(botId);
		try {
			await session.camera.unsubscribe();
		} catch {
			// unsubscribe is best-effort: the socket may already be gone, and there is
			// nothing left to clean up on our side either way.
		}
		log.info(`bot ${botId} unsubscribed from camera ${session.cameraId} (${reason})`);
		return { ok: true, reason };
	}

	/** What the PoC page renders as its status line. Safe to call for any bot. */
	status(botId) {
		const session = this.sessions.get(botId);
		if (!session) return { subscribed: false };
		const info = session.info || {};
		return {
			subscribed: true,
			cameraId: session.cameraId,
			// Straight off AppCameraInfo — this is the server telling us its own
			// camerarenderer.width/height, which is the honest answer to "what
			// quality do we actually get here".
			width: info.width ?? null,
			height: info.height ?? null,
			nearPlane: info.nearPlane ?? null,
			farPlane: info.farPlane ?? null,
			controls: describeControlFlags(info.controlFlags),
			frameSeq: session.frameSeq,
			framesRendered: session.framesRendered,
			subscribedAt: session.subscribedAt,
			idleTimeoutMs: IDLE_TIMEOUT_MS,
			// Subscribed but the rays stopped. The session is still valid as far as
			// both sides know, so there is no error to report — without this the page
			// just shows a frozen picture and no reason for it.
			stalled: isStalled(session.lastFrameAt, session.subscribedAt, Date.now()),
		};
	}

	/** Graceful teardown, called from BotManager.shutdown(). */
	async stop() {
		if (this.sweeper) {
			clearInterval(this.sweeper);
			this.sweeper = null;
		}
		await Promise.all([...this.sessions.keys()].map((botId) => this.unsubscribe(botId, "shutdown")));
		this.cameras.clear();
	}
}

module.exports = CameraHub;
