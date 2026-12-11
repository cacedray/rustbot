// One live camera session per bot (docs/camera.md 4.3): its own socket to
// Facepunch's relay on the bot owner's Rust+ identity, shared by every viewer
// who pressed Connect.
//
// Why its own socket and not the bot's: RustPlusBot's socket runs the
// library's protobuf, which cannot read camera v2 (see cameraProto.js), and a
// camera subscription is per connection (cameraUnsubscribe carries no id), so
// it would also fight the bot for the one slot. Ported from the camprobe spike
// that ran against a live server; the relay guard rails are the bots' own
// (docs/rustplus-relay.md sections 3-4):
//
//   - gate tripped -> never dials (relay_paused); BotManager closes live
//     sessions on a trip
//   - token missing, expiring within 10 min, other account's, or refused ->
//     no_token, no dial, nothing counted
//   - each dial spends the stack-wide dial budget
//   - its socket slot is `camera:<botId>`, from the camera allowance BESIDE
//     the bots' per-account cap
//   - dial failures are recorded on the gate with the bots' failure table,
//     as pseudo-bot `camera:<botId>`
//   - no redial loop: a session that had been subscribed is retried at most
//     3 times, 3s apart; anything else waits for a person to press Connect

const proto = require("./cameraProto.js");
const {
	relayUrl,
	authSubprotocols,
	decodeAuthToken,
	tokenUsable,
	classifyRelayFailure,
} = require("../rustplus/relayRoute.js");

const VERSION = 2;
const REQUEST_TIMEOUT_MS = 15000;
const HANDSHAKE_TIMEOUT_MS = 15000;
// The library resubscribes every 10s; so did the spike. Team info rides the
// same tick: 1 token each per 10s.
const RESUBSCRIBE_MS = 10000;
const IDLE_CLOSE_MS = 15000;
const RETRY_MS = 3000;
const MAX_RETRIES = 3;
// A dial over the stack's budget waits instead of failing outright.
const BUDGET_RETRY_MS = 5000;
const BUDGET_RETRIES = 6;
const LOG_LINES = 20;
// The game's own codes that end a subscription (not a transient hiccup).
const FATAL = new Set([
	"player_online",
	"not_found",
	"access_denied",
	"no_player",
	"banned",
	"invalid_id",
	"not_enabled",
	"update_app",
]);
// Rust's RemoteControllableControls.
const CONTROL_MOVEMENT = 1;
const CONTROL_MOUSE = 2;
// Turning alone is thinned to ~12 a second (the spike's rule): every input
// costs 0.01 of the account's Rust+ token bucket. A hard ceiling on top keeps
// a misbehaving page from sending hundreds a second with a button held.
const TURN_MIN_GAP_MS = 80;
const MAX_INPUTS_PER_SEC = 25;
// The drone range warning in explainLoss: the server cut a drone at ~600 m on
// [US East] Facepunch Verified 3 (2026-12-11), so past 500 a not_found means range.
const OUT_OF_RANGE_M = 500;

const wrap180 = (d) => ((((d + 540) % 360) + 360) % 360) - 180;

class GameError extends Error {
	constructor(code) {
		super(code);
		this.code = code;
	}
}

class CameraSession {
	/**
	 * botId     the bot whose owner's identity this session dials with
	 * identity  {serverId, steam, token, name, authToken} (from the ticket)
	 * relay     {gate, refusals, noteFailure(evt), reportRejected(claims)}
	 * store     the CameraStore
	 * emit      (type, body, scope) scope: "joined" | "rays" | a viewer
	 * WebSocket the ws constructor (a fake in tests)
	 * timers    {setTimeout, clearTimeout, setInterval, clearInterval}
	 */
	constructor({ botId, identity, relay, store, emit, WebSocket, timers, now, log }) {
		this.botId = String(botId);
		this.key = `camera:${this.botId}`;
		this.identity = identity || {};
		this.relay = relay || {};
		this.store = store || null;
		this.emit = emit || (() => {});
		this.WebSocket = WebSocket || require("ws");
		this.timers = timers || { setTimeout, clearTimeout, setInterval, clearInterval };
		this.now = now || Date.now;
		this.logger = log || null;

		this.status = "idle";
		this.error = null;
		this.cameraId = null;
		this.wantCamera = null;
		this.info = null;
		this.world = null;
		this.body = null;
		this.scanState = null;
		this.lines = [];
		this.viewers = new Set();

		this.ws = null;
		this.seq = 1;
		this.pending = new Map();
		this.opened = false;
		this.answered = false;
		this.dialFailed = false;
		this.userClosed = false;
		this.dialToken = null;
		this.retries = 0;
		this.subscribedSkipRays = true;
		this.liveEnts = new Map();
		this.trees = new Map();
		this.treeMeta = null;
		this.lastPose = null;
		this.noteCameraPending = false;
		this.scanning = false;
		this.kx = 4;
		this.ky = -4;
		this.lastInputAt = 0;
		this.inputWindow = { at: 0, n: 0 };

		this.resubTimer = null;
		this.idleTimer = null;
		this.retryTimer = null;
		this.budgetTimer = null;
	}

	// ---------------- viewers ----------------

	/** A viewer pressed Connect (contract `connect {cameraId, rays}`). */
	join(viewer, { cameraId, rays = false } = {}) {
		viewer.rays = !!rays;
		this.viewers.add(viewer);
		this._clearTimer("idleTimer");
		const id = String(cameraId);
		const busy = this.ws || this.retryTimer || this.budgetTimer;
		if (busy && id === (this.wantCamera || this.cameraId)) {
			// Same camera, already live or on its way: catch this viewer up.
			this._replay(viewer);
			if (this.status === "subscribed" && this.wantsRays() && this.subscribedSkipRays) {
				this._resubscribe();
			}
		} else if (this.ws && this.answered && this.status === "subscribed") {
			this._switch(id);
		} else if (busy) {
			// Dialling or reading the world: the subscribe uses the newest wish.
			this.wantCamera = id;
		} else {
			this.start(id);
		}
		this.emitState();
	}

	/**
	 * A viewer pressed Disconnect (`pressed`) or left the page. The last one
	 * pressing Disconnect ends the camera at once: that button is how the owner
	 * frees the camera before logging back into the game. A page that merely went
	 * away (reload, lost socket) gets the 15s grace instead.
	 */
	leave(viewer, { pressed = false } = {}) {
		if (!this.viewers.delete(viewer)) return;
		if (this.viewers.size === 0 && pressed && (this.ws || this.retryTimer || this.budgetTimer)) {
			this._clearTimer("idleTimer");
			this._line("Disconnect pressed - closing the camera");
			this.close();
			return;
		}
		if (this.viewers.size === 0 && (this.ws || this.retryTimer || this.budgetTimer)) {
			this._clearTimer("idleTimer");
			this.idleTimer = this.timers.setTimeout(() => {
				this.idleTimer = null;
				if (this.viewers.size === 0) {
					this._line("nobody watching for 15s - closing the camera");
					this.close();
				}
			}, IDLE_CLOSE_MS);
		}
		this.emitState();
	}

	wantsRays() {
		for (const v of this.viewers) if (v.rays) return true;
		return false;
	}

	isLive() {
		return !!(this.ws || this.retryTimer || this.budgetTimer);
	}

	// ---------------- state ----------------

	stateBody() {
		const s = {
			status: this.status,
			controlFlags: this.info ? this.info.controlFlags : 0,
			version: this.info ? this.info.version : 0,
			viewers: [...this.viewers].map((v) => v.user),
			log: this.lines.slice(),
		};
		if (this.error) s.error = this.error;
		if (this.cameraId || this.wantCamera) s.cameraId = this.wantCamera || this.cameraId;
		if (this.scanState) s.scan = { ...this.scanState };
		return s;
	}

	emitState() {
		this.emit("state", this.stateBody(), "all");
	}

	_line(text) {
		const d = new Date(this.now());
		const line = `${d.toISOString().slice(11, 19)} ${text}`;
		this.lines.push(line);
		if (this.lines.length > LOG_LINES) this.lines.splice(0, this.lines.length - LOG_LINES);
		if (this.logger) this.logger.info(text);
	}

	_replay(viewer) {
		if (this.world) this.emit("world", this.world, viewer);
		if (this.info) this.emit("info", this._infoBody(), viewer);
		if (this.body !== null) this.emit("body", this.body, viewer);
		if (this.lastPose) {
			this.emit(
				"view",
				{ ...this.lastPose, all: true, ents: [...this.liveEnts.values()], removed: [] },
				viewer,
			);
		}
		if (this.treeMeta && this.trees.size) {
			this.emit("trees", { meta: this.treeMeta, cells: [...this.trees.values()], dropped: [] }, viewer);
		}
	}

	_infoBody() {
		const i = this.info;
		return {
			width: i.width,
			height: i.height,
			nearPlane: i.nearPlane,
			farPlane: i.farPlane,
			controlFlags: i.controlFlags,
			version: i.version,
		};
	}

	// ---------------- dialling ----------------

	// The guard rails, in the bots' order (connectionRoute.planDial): gate,
	// token, account slot, dial budget. Nothing is spent on a dial that
	// cannot happen. Returns {ok, token} or {ok: false, code, line}.
	_plan() {
		const id = this.identity;
		if (!id.serverId) {
			return {
				ok: false,
				code: "repair_needed",
				line: "this bot has no relay id - the server has to be paired again in game",
			};
		}
		const gate = this.relay.gate;
		// No gate is a wiring bug, not a reason to dial unguarded.
		if (!gate || !gate.isOpen()) {
			return { ok: false, code: "relay_paused", line: "relay traffic is paused (relay gate) - not dialling" };
		}
		const token = typeof id.authToken === "string" && id.authToken ? id.authToken : null;
		const claims = token ? decodeAuthToken(token) : null;
		const refused = token && this.relay.refusals ? this.relay.refusals.get(token) : null;
		if (!claims || claims.steamId !== String(id.steam) || refused || !tokenUsable(claims, this.now())) {
			return { ok: false, code: "no_token", line: "no usable Rust+ link token - the owner has to link Rust+ again" };
		}
		const extra = gate.maxCameraSocketsPerAccount || 1;
		if (!gate.claimSocket(this.key, id.steam, { extra })) {
			return { ok: false, code: "account_busy", line: "this Steam account already holds its camera socket" };
		}
		return { ok: true, token };
	}

	/** Dial for `cameraId` (a person pressed Connect, or a retry). */
	start(cameraId) {
		this.wantCamera = String(cameraId);
		this.userClosed = false;
		this.error = null;
		this.status = "connecting";
		const plan = this._plan();
		if (!plan.ok) {
			this._fail(plan.code, plan.line);
			return;
		}
		this._dialWhenBudget(plan.token, 0);
	}

	_dialWhenBudget(token, attempt) {
		this.budgetTimer = null;
		if (this.userClosed) return;
		const gate = this.relay.gate;
		if (!gate || !gate.isOpen()) {
			this._fail("relay_paused", "relay traffic is paused (relay gate) - not dialling");
			return;
		}
		if (!gate.tryDial()) {
			if (attempt >= BUDGET_RETRIES) {
				this._fail("relay_down", "the stack's relay dial budget stayed spent for 30s - try again");
				return;
			}
			if (attempt === 0) this._line("waiting for the relay dial budget");
			this.budgetTimer = this.timers.setTimeout(
				() => this._dialWhenBudget(token, attempt + 1),
				BUDGET_RETRY_MS,
			);
			this.emitState();
			return;
		}
		this._dial(token);
	}

	_dial(token) {
		this.opened = false;
		this.answered = false;
		this.dialFailed = false;
		this.dialToken = token;
		this._line(`connecting to ${this.identity.name || "the server"} through the relay`);
		this.emitState();
		let ws;
		try {
			// Relay sockets never take the egress proxy agent (rustplus-relay.md s5).
			ws = new this.WebSocket(relayUrl(this.identity.serverId), authSubprotocols(token), {
				handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
			});
		} catch (err) {
			this._onDialFailure(err);
			return;
		}
		this.ws = ws;
		ws.on("open", () => {
			if (this.ws !== ws) return;
			this.opened = true;
			this._startup().catch(() => {});
		});
		ws.on("message", (data) => {
			if (this.ws !== ws) return;
			this._onMessage(data);
		});
		ws.on("error", (err) => {
			if (this.ws !== ws) return;
			if (!this.opened) this._onDialFailure(err);
			else if (this.logger) this.logger.warn(`camera socket error: ${err && err.message}`);
		});
		ws.on("close", (code) => {
			if (this.ws !== ws) return;
			this._onClose(code);
		});
	}

	// The relay refused or never answered the upgrade: the bots' failure
	// table, applied the bots' way.
	_onDialFailure(err) {
		if (this.dialFailed) return;
		this.dialFailed = true;
		const failure = classifyRelayFailure(err);
		const token = this.dialToken;
		if (failure.tokenRefused && token) {
			if (this.relay.refusals) this.relay.refusals.mark(token, failure.status);
			if (failure.status === 403 && typeof this.relay.reportRejected === "function") {
				const claims = decodeAuthToken(token);
				if (claims && claims.iss != null) {
					this.relay.reportRejected({ steamId: claims.steamId, iss: claims.iss, status: failure.status });
				}
			}
		}
		if (failure.gate && typeof this.relay.noteFailure === "function") {
			this.relay.noteFailure({
				botId: this.key,
				steamId: String(this.identity.steam),
				kind: failure.gate,
				status: failure.status,
			});
		}
		const code = failure.status === 401 || failure.status === 403 ? "relay_refused" : "relay_down";
		this._fail(code, `relay dial failed: ${failure.detail}`);
	}

	async _startup() {
		try {
			const r = await this._send(proto.getInfo());
			if (r.error) throw new GameError(r.error);
			const info = r.info || {};
			this.world = {
				levelUrl: info.levelUrl || null,
				mapImageUrl: info.mapImageUrl || null,
				size: info.mapSize || 0,
				buildDate: info.buildDate || 0,
				branch: info.branch || "",
				wipe: null,
			};
			if (this.store) {
				const res = await this.store.setWorld(this.botId, this.world);
				this.world.wipe = res.wipe;
				if (res.wiped) {
					this._line("new map file: the stored places were from an old wipe and are gone");
					this.emit("index", null, "all");
				}
				await this.store.beginSession(this.botId);
			}
			this.emit("world", this.world, "joined");
			await this._subscribe(this.wantCamera, { fresh: true });
		} catch (err) {
			this._failFrom(err);
		}
	}

	_failFrom(err) {
		if (this.userClosed || !this.ws) return;
		if (err instanceof GameError) this._fail(err.code, `the game answered ${err.code}`);
		else this._fail("relay_down", `camera request failed: ${(err && err.message) || err}`);
	}

	async _subscribe(cameraId, { fresh = false } = {}) {
		if (fresh) this._line(`subscribing to ${JSON.stringify(cameraId)}`);
		const skipRays = !this.wantsRays();
		const r = await this._send(proto.cameraSubscribe({ cameraId, version: VERSION, skipRays }));
		if (r.error) throw new GameError(r.error);
		const info = r.cameraSubscribeInfo || { width: 0, height: 0, nearPlane: 0, farPlane: 0, controlFlags: 0, version: 1 };
		if (info.version < VERSION) {
			// v1 is rays only: nothing for the page to draw.
			this._fail("no_premium", "the game granted camera version 1 (the owner's account has no Rust+ Premium)");
			return;
		}
		this.subscribedSkipRays = skipRays;
		const changed = !this.info || this.info.controlFlags !== info.controlFlags || this.cameraId !== cameraId;
		this.info = info;
		this.cameraId = cameraId;
		if (fresh || changed) {
			this.status = "subscribed";
			this.error = null;
			this.retries = 0;
			this.noteCameraPending = true;
			this._line(`subscribed: version ${info.version}, ${info.width}x${info.height}`);
			this.emit("info", this._infoBody(), "joined");
			this.emitState();
			this._refreshBody();
		}
		if (!this.resubTimer) {
			this.resubTimer = this.timers.setInterval(() => this._resubscribe(), RESUBSCRIBE_MS);
		}
	}

	_resubscribe() {
		if (!this.ws || !this.answered || this.status !== "subscribed" || !this.cameraId) return;
		const cameraId = this.cameraId;
		this._subscribe(cameraId).then(
			() => this._refreshBody(),
			async (err) => {
				if (!(err instanceof GameError)) {
					this._line(`resubscribe failed: ${err && err.message}`);
					return;
				}
				this._line(`resubscribe refused: ${err.code}`);
				if (!FATAL.has(err.code)) return;
				const why = await this.explainLoss(err.code);
				if (why === "character_died") this._line("that means: the owner's sleeping character was killed");
				if (why === "out_of_range") this._line(`that means: out of range, ${this.lostAt} m from the character`);
				this._fail(why, null);
			},
		);
	}

	_switch(cameraId) {
		this._line(`switching to ${JSON.stringify(cameraId)}`);
		this.wantCamera = cameraId;
		this.status = "connecting";
		this.scanning = false;
		this.scanState = null;
		this._resetLive();
		this.emit("view", { fov: 65, pos: [0, 0, 0], rot: [0, 0, 0], hour: 12, time: 0, all: true, ents: [], removed: [] }, "joined");
		this._send(proto.cameraUnsubscribe())
			.catch(() => {})
			.then(() => this._subscribe(cameraId, { fresh: true }))
			.catch((err) => this._failFrom(err));
	}

	_resetLive() {
		this.liveEnts.clear();
		this.trees.clear();
		this.treeMeta = null;
		this.lastPose = null;
		this.info = null;
	}

	// ---------------- requests ----------------

	_send(body) {
		return new Promise((resolve, reject) => {
			const ws = this.ws;
			if (!ws || ws.readyState !== 1) {
				reject(new Error("not connected"));
				return;
			}
			const seq = this.seq++;
			const t = this.timers.setTimeout(() => {
				this.pending.delete(seq);
				reject(new Error("timeout"));
			}, REQUEST_TIMEOUT_MS);
			this.pending.set(seq, { resolve, reject, t });
			try {
				ws.send(proto.request(seq, this.identity.steam, this.identity.token, body));
			} catch (err) {
				this.timers.clearTimeout(t);
				this.pending.delete(seq);
				reject(err);
			}
		});
	}

	_onMessage(data) {
		let m;
		try {
			m = proto.decodeMessage(data);
		} catch (err) {
			if (this.logger) this.logger.warn(`camera decode error: ${err.message}`);
			return;
		}
		if (m.response) {
			this.answered = true;
			const p = this.pending.get(m.response.seq);
			if (p) {
				this.timers.clearTimeout(p.t);
				this.pending.delete(m.response.seq);
				p.resolve(m.response);
			}
		}
		if (m.broadcast) this._onBroadcast(m.broadcast);
	}

	_onBroadcast(b) {
		if (this.status !== "subscribed") return;
		if (b.view) this._onView(b.view);
		if (b.trees) this._onTrees(b.trees);
		if (b.rays) this.emit("rays", b.rays, "rays");
	}

	_onView(v) {
		this.lastPose = { fov: v.fov, pos: v.pos, rot: v.rot, hour: v.hour, time: v.time };
		if (v.all) this.liveEnts.clear();
		for (const id of v.removed) this.liveEnts.delete(id);
		for (const en of v.ents) this.liveEnts.set(en.id, en);
		this.emit("view", v, "joined");
		if (this.noteCameraPending && this.store) {
			this.noteCameraPending = false;
			this.store
				.noteCamera(this.botId, { id: this.cameraId, pos: v.pos, controlFlags: this.info.controlFlags })
				.catch(() => {});
		}
		if (this.store && v.ents.length) this.store.addView(this.botId, v.ents).catch(() => {});
	}

	_onTrees(t) {
		this.treeMeta = { cellSize: t.cellSize, gridSize: t.gridSize, radius: t.radius };
		for (const i of t.dropped) this.trees.delete(i);
		for (const c of t.cells) this.trees.set(c.index, c);
		this.emit("trees", { meta: this.treeMeta, cells: t.cells, dropped: t.dropped }, "joined");
		if (this.store && t.cells.length) this.store.addTrees(this.botId, this.treeMeta, t.cells).catch(() => {});
	}

	// The owner's own character from the team list: map coordinates minus half
	// the map. The height is left to the page, which has the terrain.
	async getBody() {
		const r = await this._send(proto.getTeamInfo());
		if (r.error || !r.teamInfo) return null;
		const m = r.teamInfo.members.find((x) => x.steamId === String(this.identity.steam));
		if (!m) return null;
		const half = (this.world ? this.world.size : 0) / 2;
		return { x: m.x - half, y: null, z: m.y - half, alive: m.alive, online: m.online };
	}

	_refreshBody() {
		this.getBody().then(
			(b) => {
				if (b === null && this.body === null) return;
				this.body = b;
				this.emit("body", b, "joined");
			},
			() => {},
		);
	}

	bodyDistance() {
		if (!this.body || !this.lastPose) return null;
		// Horizontal only: node has no terrain, and the cut is a ground range.
		return Math.hypot(this.lastPose.pos[0] - this.body.x, this.lastPose.pos[2] - this.body.z);
	}

	// Why the camera was lost, in more useful words than the game's own code.
	async explainLoss(code) {
		const drone = !!(this.info && this.info.controlFlags & CONTROL_MOVEMENT);
		if (code === "no_player") {
			const b = await this.getBody().catch(() => null);
			return b && !b.alive ? "character_died" : "no_player";
		}
		if (code === "not_found" && drone) {
			const d = this.bodyDistance();
			if (d !== null && d > OUT_OF_RANGE_M) {
				this.lostAt = Math.round(d);
				return "out_of_range";
			}
		}
		return code;
	}

	// ---------------- control ----------------

	/** Buttons + mouse delta, passed through as cameraInput. */
	input(buttons, dx, dy) {
		if (this.status !== "subscribed" || this.scanning || !this.ws) return;
		const b = Math.max(0, Math.floor(Number(buttons) || 0)) >>> 0;
		const clamp = (v) => Math.max(-100, Math.min(100, Number.isFinite(Number(v)) ? Number(v) : 0));
		const x = clamp(dx);
		const y = clamp(dy);
		const now = this.now();
		const release = b === 0 && x === 0 && y === 0;
		// A release (all zero) always goes through: dropping one leaves a key
		// "held" for the game's 1.5s input timeout.
		if (!release) {
			if (b === 0 && now - this.lastInputAt < TURN_MIN_GAP_MS) return;
			if (now - this.inputWindow.at >= 1000) this.inputWindow = { at: now, n: 0 };
			if (this.inputWindow.n >= MAX_INPUTS_PER_SEC) return;
			this.inputWindow.n += 1;
		}
		this.lastInputAt = now;
		this._send(proto.cameraInput({ buttons: b, x, y })).then(
			(r) => {
				if (r.error) this._line(`input refused: ${r.error}`);
			},
			() => {},
		);
	}

	/** Sweep a turning camera once. Returns null or an error code. */
	scan() {
		if (this.status !== "subscribed" || !this.lastPose || !this.info) return "not_subscribed";
		if (this.info.controlFlags & CONTROL_MOVEMENT) return "not_turning";
		if (!(this.info.controlFlags & CONTROL_MOUSE)) return "not_turning";
		if (this.scanning) return "scanning";
		this._runScan().catch(() => {});
		return null;
	}

	_sleep(ms) {
		return new Promise((r) => this.timers.setTimeout(r, ms));
	}

	_aim() {
		const p = this.lastPose;
		return p ? { pitch: wrap180((p.rot[0] * 180) / Math.PI), yaw: (p.rot[1] * 180) / Math.PI, fov: p.fov } : null;
	}

	async _rawInput(buttons, dx, dy) {
		const r = await this._send(proto.cameraInput({ buttons, x: dx, y: dy }));
		if (r.error) throw new Error(r.error);
	}

	// Degrees per input unit depend on zoom (~4 at fov 26, ~7 yaw / ~4.3 pitch
	// at 65), so they are measured before each sweep and re-learnt from every move.
	async _calibrate() {
		let a = this._aim();
		await this._rawInput(0, 1, 0);
		await this._sleep(450);
		let b = this._aim();
		const dyaw = wrap180(b.yaw - a.yaw);
		if (Math.abs(dyaw) > 0.3) this.kx = dyaw;
		a = b;
		const up = a.pitch > 0 ? 1 : -1;
		await this._rawInput(0, 0, up);
		await this._sleep(450);
		b = this._aim();
		const dp = b.pitch - a.pitch;
		if (Math.abs(dp) > 0.3) this.ky = dp / up;
	}

	async _aimTo(pitch, yaw, tol = 2.5) {
		let stuck = 0;
		for (let i = 0; i < 12; i++) {
			const a = this._aim();
			const dp = pitch - a.pitch;
			const dyaw = wrap180(yaw - a.yaw);
			if (Math.abs(dp) < tol && Math.abs(dyaw) < tol) return true;
			const clamp = (v) => Math.max(-14, Math.min(14, v));
			const ux = Math.abs(dyaw) < tol * 0.4 ? 0 : clamp(dyaw / this.kx);
			const uy = Math.abs(dp) < tol * 0.4 ? 0 : clamp(dp / this.ky);
			await this._rawInput(0, ux, uy);
			await this._sleep(450);
			const b = this._aim();
			const my = wrap180(b.yaw - a.yaw);
			const mp = b.pitch - a.pitch;
			if (Math.abs(ux) > 0.5 && Math.abs(my) > 1) this.kx = my / ux;
			if (Math.abs(uy) > 0.5 && Math.abs(mp) > 1) this.ky = mp / uy;
			if (Math.abs(mp) < 0.3 && Math.abs(my) < 0.3) {
				if (++stuck >= 2) return false;
			} else stuck = 0;
		}
		return false;
	}

	// Zoom is FIRE_PRIMARY (1024) press + release; levels cycle 65 -> ... ->
	// 16.25. The fov is read only once it has stopped changing.
	async _zoomStep() {
		await this._rawInput(1024, 0, 0);
		await this._sleep(120);
		await this._rawInput(0, 0, 0);
		let last = -1;
		for (let i = 0; i < 12; i++) {
			await this._sleep(250);
			const f = this._aim().fov;
			if (Math.abs(f - last) < 0.05) break;
			last = f;
		}
		return this._aim().fov;
	}

	async _zoomTo(test) {
		for (let i = 0; i < 6 && !test(this._aim().fov); i++) await this._zoomStep();
	}

	// Measured on the owner's base: one fixed view lists a sliver; 6 yaw stops
	// x pitch 12 and 58 with a 1.5s dwell found 9 -> 1,344 objects in ~60-100s.
	async _runScan() {
		this.scanning = true;
		const start = this._aim();
		try {
			this._line("scan: looking all the way round");
			await this._zoomTo((f) => f >= 60);
			await this._calibrate();
			const stops = [];
			for (const pitch of [12, 58]) for (let k = 0; k < 6; k++) stops.push([pitch, start.yaw + k * 60]);
			for (let i = 0; i < stops.length; i++) {
				if (this.status !== "subscribed" || !this.scanning) break;
				this.scanState = { step: i + 1, total: stops.length };
				this.emitState();
				await this._aimTo(stops[i][0], stops[i][1]);
				await this._sleep(1500);
			}
			if (this.status === "subscribed") {
				await this._zoomTo((f) => Math.abs(f - start.fov) < 1.5);
				await this._calibrate();
				await this._aimTo(start.pitch > 80 ? 12 : start.pitch, start.yaw, 1.5);
				this._line("scan done");
			}
		} catch (err) {
			this._line(`scan stopped: ${err.message}`);
		}
		this.scanning = false;
		this.scanState = null;
		if (this.store) this.store.flush(this.botId).catch(() => {});
		this.emitState();
	}

	// ---------------- teardown ----------------

	_clearTimer(name) {
		if (!this[name]) return;
		if (name === "resubTimer") this.timers.clearInterval(this[name]);
		else this.timers.clearTimeout(this[name]);
		this[name] = null;
	}

	_teardownSocket() {
		this._clearTimer("resubTimer");
		for (const p of this.pending.values()) {
			this.timers.clearTimeout(p.t);
			p.reject(new Error("closed"));
		}
		this.pending.clear();
		const ws = this.ws;
		this.ws = null;
		if (ws) {
			try {
				ws.close();
			} catch {
				// already gone
			}
		}
		if (this.relay.gate) this.relay.gate.releaseSocket(this.key);
		this.scanning = false;
		this.scanState = null;
		if (this.store) this.store.unload(this.botId).catch(() => {});
	}

	// Ends the live session with an error the page shows. No retry.
	_fail(code, line) {
		if (line) this._line(line);
		this.userClosed = true;
		this._clearTimer("retryTimer");
		this._clearTimer("budgetTimer");
		this._clearTimer("idleTimer");
		this._teardownSocket();
		if (this.relay.gate && !this.ws) this.relay.gate.releaseSocket(this.key);
		this.status = "error";
		this.error = code;
		this.viewers.clear();
		this._resetLive();
		this.emitState();
	}

	_onClose(code) {
		const wasLive = this.status === "subscribed";
		const answered = this.answered;
		this.ws = null;
		this._teardownSocket();
		if (this.dialFailed || this.userClosed) return;
		if (!answered) {
			// Accepted the upgrade, then closed before any Rust+ response: a
			// failed dial (the bots' `closed_early`), never counted on the gate.
			const f = classifyRelayFailure({ code: "RELAY_CLOSED_EARLY", message: "closed early" });
			this._fail("relay_down", `relay dial failed: ${f.detail} (code ${code})`);
			return;
		}
		if (wasLive && this.retries < MAX_RETRIES && this.viewers.size) {
			this.retries += 1;
			this.status = "connecting";
			this._line(`connection to the camera closed (code ${code}) - retry ${this.retries} of ${MAX_RETRIES} in 3s`);
			const cameraId = this.cameraId;
			this._resetLive();
			// retries resets only once a retry is subscribed again, so three
			// drops in a row end it.
			this.retryTimer = this.timers.setTimeout(() => {
				this.retryTimer = null;
				if (this.userClosed || !this.viewers.size) return;
				this.start(cameraId);
			}, RETRY_MS);
			this.emitState();
			return;
		}
		this._fail("relay_down", `connection to the camera closed (code ${code})`);
	}

	/** The last viewer left, or shutdown: unsubscribe and close. */
	close() {
		this.userClosed = true;
		this._clearTimer("retryTimer");
		this._clearTimer("budgetTimer");
		this._clearTimer("idleTimer");
		const ws = this.ws;
		if (ws && ws.readyState === 1 && this.answered) {
			// Best effort, not awaited: the socket closes right after.
			try {
				ws.send(proto.request(this.seq++, this.identity.steam, this.identity.token, proto.cameraUnsubscribe()));
			} catch {
				// closing anyway
			}
		}
		if (ws) this._line("disconnected");
		this._teardownSocket();
		if (this.relay.gate) this.relay.gate.releaseSocket(this.key);
		if (this.status !== "error") this.status = "idle";
		this.viewers.clear();
		this._resetLive();
		this.emitState();
	}

	/** The relay gate tripped: closed, and the page says why. */
	pauseForGate() {
		if (!this.isLive()) return;
		this.close();
		this.status = "error";
		this.error = "relay_paused";
		this._line("relay traffic paused by the relay gate");
		this.emitState();
	}
}

module.exports = {
	CameraSession,
	FATAL,
	VERSION,
	RESUBSCRIBE_MS,
	IDLE_CLOSE_MS,
	RETRY_MS,
	MAX_RETRIES,
	OUT_OF_RANGE_M,
};
