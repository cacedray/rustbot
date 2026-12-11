// The camera page's side of node-bot (docs/camera.md 4.1, 4.2): one-time
// tickets, the browser websocket, the viewers of each bot and the fan-out of
// a live session to them.
//
// Why a websocket of its own: a live camera sends ~10 object lists a second
// plus tree cells; the dashboard's channel (backend polls node every 2s, text
// frames) cannot carry that. The browser gets a ticket through the backend,
// which has already checked that the user may open this bot's dashboard, and
// then talks to node-bot directly (nginx /camws -> :2266/camera/stream).
//
// A ticket keeps the dial identity (relay id, Steam id, pairing token,
// account token) server-side; the browser never sees a token.

const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const { CameraSession } = require("./CameraSession.js");
const { makeLog } = require("../util/log.js");

const TICKET_TTL_MS = 60 * 1000;
// Tickets are issued only by the backend (control key), but a bounded map is
// still the honest shape for anything keyed by a caller.
const MAX_TICKETS = 2000;
const MAX_FRAME_BYTES = 16 * 1024;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const MAX_CELLS_PER_REQUEST = 64;
const CHANGED_EVERY_MS = 5000;
const MAX_CAMERA_ID_LENGTH = 64;

// ---------------- message validation (pure) ----------------

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const cellIdList = (ids) =>
	Array.isArray(ids) && ids.length <= MAX_CELLS_PER_REQUEST && ids.every((x) => Number.isInteger(x) && x >= 0);

/**
 * One incoming frame (already a string) -> {ok: true, msg} or {ok: false,
 * code, message}. Only the contract's shapes pass; extra keys are dropped.
 */
function parseClientMessage(text) {
	let m;
	try {
		m = JSON.parse(text);
	} catch {
		return { ok: false, code: "bad_request", message: "frame is not JSON" };
	}
	if (!isObj(m) || typeof m.t !== "string") return { ok: false, code: "bad_request", message: "missing t" };
	switch (m.t) {
		case "connect": {
			const id = m.cameraId;
			if (typeof id !== "string" || !id.trim() || id.length > MAX_CAMERA_ID_LENGTH) {
				return { ok: false, code: "bad_request", message: "cameraId must be a short string" };
			}
			if (m.rays !== undefined && typeof m.rays !== "boolean") {
				return { ok: false, code: "bad_request", message: "rays must be a boolean" };
			}
			return { ok: true, msg: { t: "connect", cameraId: id.trim(), rays: !!m.rays } };
		}
		case "disconnect":
		case "scan":
		case "ping":
			return { ok: true, msg: { t: m.t } };
		case "input": {
			const nums = ["b", "x", "y"].map((k) => (m[k] === undefined ? 0 : m[k]));
			if (!nums.every((n) => typeof n === "number" && Number.isFinite(n))) {
				return { ok: false, code: "bad_request", message: "input needs numbers b, x, y" };
			}
			if (!Number.isInteger(nums[0]) || nums[0] < 0 || nums[0] > 0xffffffff) {
				return { ok: false, code: "bad_request", message: "b must be a button bit set" };
			}
			return { ok: true, msg: { t: "input", b: nums[0], x: nums[1], y: nums[2] } };
		}
		case "cells":
			if (!cellIdList(m.ids)) {
				return { ok: false, code: "bad_request", message: `ids: at most ${MAX_CELLS_PER_REQUEST} cell ids` };
			}
			return { ok: true, msg: { t: "cells", ids: m.ids } };
		case "forget":
			if (m.all === true) return { ok: true, msg: { t: "forget", all: true } };
			if (!cellIdList(m.ids)) {
				return { ok: false, code: "bad_request", message: "forget needs ids or all: true" };
			}
			return { ok: true, msg: { t: "forget", ids: m.ids } };
		default:
			return { ok: false, code: "bad_request", message: `unknown t ${JSON.stringify(m.t).slice(0, 40)}` };
	}
}

// ---------------- the hub ----------------

class CameraHub {
	/**
	 * store          the CameraStore
	 * relay          {gate, refusals, noteFailure, reportRejected} (BotManager's)
	 * createSession  (botId, identity, emit) -> session; the real CameraSession
	 *                by default, the dev server's simulated one there
	 * redeem         optional ticket override (the dev server's fixed "dev")
	 */
	constructor({
		store,
		relay = {},
		createSession = null,
		redeem = null,
		WebSocket = null,
		now = Date.now,
		timers = { setTimeout, clearTimeout, setInterval, clearInterval },
		log = makeLog("camera"),
	} = {}) {
		this.store = store;
		this.relay = relay;
		this.now = now;
		this.timers = timers;
		this.log = log;
		this.redeemOverride = redeem;
		this.createSession =
			createSession ||
			((botId, identity, emit) =>
				new CameraSession({
					botId,
					identity,
					relay: this.relay,
					store: this.store,
					emit,
					WebSocket: WebSocket || undefined,
					timers: this.timers,
					now: this.now,
					log: this.log.child(String(botId)),
				}));
		this.tickets = new Map(); // ticket -> {botId, user, identity, expiresAt}
		this.viewers = new Map(); // botId -> Set(viewer)
		this.sessions = new Map(); // botId -> session
		this.changedTimer = null;
		this.wss = null; // made on the first upgrade: tests that never upgrade build no server
	}

	// ---------------- tickets ----------------

	/** POST /camera/ticket. 32 random bytes, single use, 60s. */
	issueTicket({ botId, user, identity }) {
		this._pruneTickets();
		if (this.tickets.size >= MAX_TICKETS) {
			// Oldest first: Map iteration is insertion order.
			this.tickets.delete(this.tickets.keys().next().value);
		}
		const ticket = crypto.randomBytes(32).toString("base64url");
		this.tickets.set(ticket, {
			botId: String(botId),
			user: String(user),
			identity: { ...identity },
			expiresAt: this.now() + TICKET_TTL_MS,
		});
		return { ticket, expiresInMs: TICKET_TTL_MS };
	}

	/** The ticket's binding, consumed; null when unknown, used or expired. */
	redeemTicket(ticket) {
		if (this.redeemOverride) {
			const fixed = this.redeemOverride(ticket);
			if (fixed) return fixed;
		}
		if (typeof ticket !== "string" || !ticket) return null;
		const entry = this.tickets.get(ticket);
		if (!entry) return null;
		this.tickets.delete(ticket);
		if (entry.expiresAt <= this.now()) return null;
		return entry;
	}

	_pruneTickets() {
		const now = this.now();
		for (const [t, e] of this.tickets) if (e.expiresAt <= now) this.tickets.delete(t);
	}

	// ---------------- the websocket ----------------

	/**
	 * The HTTP server's 'upgrade' for exactly /camera/stream (RestHandler
	 * routes it here). Bad, used or expired ticket: 401 and no upgrade.
	 */
	handleUpgrade(req, socket, head) {
		let ticket = null;
		try {
			ticket = new URL(req.url, "http://camera").searchParams.get("ticket");
		} catch {
			ticket = null;
		}
		const entry = this.redeemTicket(ticket);
		if (!entry) {
			refuseUpgrade(socket, 401, { error: "bad or expired ticket" });
			return;
		}
		if (!this.wss) {
			// maxPayload: a bigger incoming frame closes the socket with 1009.
			this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
		}
		this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, entry));
	}

	/** A browser socket that redeemed `entry`. Exported for tests. */
	attach(ws, entry) {
		const viewer = {
			ws,
			botId: entry.botId,
			user: entry.user,
			identity: entry.identity,
			joined: false,
			rays: false,
		};
		let set = this.viewers.get(viewer.botId);
		if (!set) this.viewers.set(viewer.botId, (set = new Set()));
		set.add(viewer);
		this.log.info(`viewer ${viewer.user} opened the camera page of bot ${viewer.botId}`);

		ws.on("message", (data, isBinary) => {
			if (isBinary) {
				this.send(viewer, { t: "error", code: "bad_request", message: "text frames only" });
				return;
			}
			this.onMessage(viewer, data.toString("utf8")).catch((err) => {
				this.log.warn(`camera message failed: ${err && err.message}`);
			});
		});
		ws.on("close", () => this.detach(viewer));
		ws.on("error", () => {});

		this.send(viewer, { t: "hello", botId: viewer.botId, user: viewer.user, canControl: true });
		// hello, index, state, in that order. Always a state, also when nothing is
		// live: the page shows "loading" until it has one.
		this._sendIndex(viewer).then(() => {
			const session = this.sessions.get(viewer.botId);
			this.send(viewer, { t: "state", ...(session ? bystanderState(session.stateBody()) : { status: "idle", controlFlags: 0, version: 0, viewers: [], log: [] }) });
		});
		return viewer;
	}

	detach(viewer) {
		const set = this.viewers.get(viewer.botId);
		if (!set || !set.delete(viewer)) return;
		if (!set.size) this.viewers.delete(viewer.botId);
		const session = this.sessions.get(viewer.botId);
		if (session) session.leave(viewer);
		this._maybeDropSession(viewer.botId);
	}

	async onMessage(viewer, text) {
		if (Buffer.byteLength(text) > MAX_FRAME_BYTES) {
			// ws's maxPayload already closes on this; kept for attach() callers in tests.
			viewer.ws.close(1009, "frame too large");
			return;
		}
		const parsed = parseClientMessage(text);
		if (!parsed.ok) {
			this.send(viewer, { t: "error", code: parsed.code, message: parsed.message });
			return;
		}
		const m = parsed.msg;
		const botId = viewer.botId;
		switch (m.t) {
			case "ping":
				this.send(viewer, { t: "pong" });
				return;
			case "connect": {
				const session = this._session(botId, viewer.identity);
				// An idle session dials with the newest ticket's identity (the
				// owner may have linked Rust+ again since the last one).
				if (!session.isLive()) session.identity = { ...viewer.identity };
				viewer.joined = true;
				session.join(viewer, { cameraId: m.cameraId, rays: m.rays });
				this._armChanged();
				return;
			}
			case "disconnect": {
				viewer.joined = false;
				const session = this.sessions.get(botId);
				if (session) session.leave(viewer, { pressed: true });
				// Others may still be watching: this viewer's own page must stop saying LIVE.
				if (session) this._sendRaw(viewer, JSON.stringify({ t: "state", ...bystanderState(session.stateBody()) }));
				return;
			}
			case "input": {
				const session = this.sessions.get(botId);
				if (session && viewer.joined) session.input(m.b, m.x, m.y);
				return;
			}
			case "scan": {
				const session = this.sessions.get(botId);
				const err = session && viewer.joined ? session.scan() : "not_subscribed";
				if (err) this.send(viewer, { t: "error", code: err, message: scanMessage(err) });
				return;
			}
			case "cells": {
				const cells = await this.store.readCells(botId, m.ids);
				this.send(viewer, { t: "cells", cells });
				return;
			}
			case "forget": {
				await this.store.forget(botId, m.all ? { all: true } : { ids: m.ids });
				this.log.info(`viewer ${viewer.user} forgot ${m.all ? "every stored cell" : `${m.ids.length} cell(s)`} of bot ${botId}`);
				for (const v of this._viewersOf(botId)) this._sendIndex(v);
				return;
			}
		}
	}

	_session(botId, identity) {
		let session = this.sessions.get(botId);
		if (!session) {
			session = this.createSession(botId, identity, (type, body, scope) => this._emit(botId, type, body, scope));
			this.sessions.set(botId, session);
		}
		return session;
	}

	// A session with nobody on the page and nothing live is forgotten.
	_maybeDropSession(botId) {
		const session = this.sessions.get(botId);
		if (!session) return;
		if (this.viewers.has(botId)) return;
		if (session.isLive()) return; // closes itself after the 15s grace
		this.sessions.delete(botId);
	}

	_viewersOf(botId) {
		return [...(this.viewers.get(botId) || [])];
	}

	// The session's fan-out. scope "all" = everyone on the page, "joined" =
	// viewers in the live session, "rays" = joined viewers who asked for rays,
	// or one viewer object.
	_emit(botId, type, body, scope) {
		if (type === "index") {
			for (const v of this._viewersOf(botId)) this._sendIndex(v);
			return;
		}
		if (type === "state" && scope === "all") {
			// Someone on the page who has not joined the live session is not live:
			// they get "idle" plus who is watching what, so the page can offer to join.
			const session = this.sessions.get(botId);
			const live = session ? session.viewers : new Set();
			const joined = JSON.stringify({ t: "state", ...body });
			const other = JSON.stringify({ t: "state", ...bystanderState(body) });
			for (const v of this._viewersOf(botId)) this._sendRaw(v, live.has(v) ? joined : other);
			if (body.status !== "subscribed" && body.status !== "connecting") this.timers.setTimeout(() => this._maybeDropSession(botId), 0);
			return;
		}
		const frame = JSON.stringify(type === "state" ? { t: "state", ...body } : { t: type, ...wrap(body) });
		let targets;
		if (scope && typeof scope === "object") targets = [scope];
		else {
			const all = this._viewersOf(botId);
			const session = this.sessions.get(botId);
			const live = session ? session.viewers : new Set();
			if (scope === "all") targets = all;
			else if (scope === "rays") targets = all.filter((v) => live.has(v) && v.rays);
			else targets = all.filter((v) => live.has(v));
		}
		for (const v of targets) this._sendRaw(v, frame);
		if (type === "state" && body.status !== "subscribed" && body.status !== "connecting") {
			// The session may have ended: forget it if nobody is on the page.
			this.timers.setTimeout(() => this._maybeDropSession(botId), 0);
		}
	}

	async _sendIndex(viewer) {
		try {
			const index = await this.store.index(viewer.botId);
			this.send(viewer, { t: "index", ...index });
		} catch (err) {
			this.log.warn(`camera index of bot ${viewer.botId} unreadable: ${err && err.message}`);
			this.send(viewer, { t: "index", world: null });
		}
	}

	send(viewer, obj) {
		this._sendRaw(viewer, JSON.stringify(obj));
	}

	// A viewer that falls 4 MB behind is dropped rather than buffered without
	// bound: one stalled browser must not grow this process's memory.
	_sendRaw(viewer, frame) {
		const ws = viewer.ws;
		if (!ws || ws.readyState !== 1) return;
		if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
			this.log.warn(`viewer ${viewer.user} of bot ${viewer.botId} fell 4 MB behind - dropped`);
			try {
				ws.terminate();
			} catch {
				// gone already
			}
			this.detach(viewer);
			return;
		}
		ws.send(frame);
	}

	// `changed`: the store's index delta, at most every 5s while anything is live.
	_armChanged() {
		if (this.changedTimer) return;
		this.changedTimer = this.timers.setInterval(() => this.pushChanges(), CHANGED_EVERY_MS);
		if (this.changedTimer && this.changedTimer.unref) this.changedTimer.unref();
	}

	pushChanges() {
		let live = 0;
		for (const [botId, session] of this.sessions) {
			if (session.isLive()) live += 1;
			const delta = this.store.takeChanges(botId);
			if (!delta) continue;
			const frame = JSON.stringify({ t: "changed", ...delta });
			for (const v of this._viewersOf(botId)) this._sendRaw(v, frame);
		}
		if (!live && this.changedTimer) {
			this.timers.clearInterval(this.changedTimer);
			this.changedTimer = null;
		}
	}

	// ---------------- lifecycle ----------------

	/** BotManager: the relay gate tripped. Every live session closes. */
	onRelayGateTripped() {
		let n = 0;
		for (const session of this.sessions.values()) {
			if (!session.isLive()) continue;
			n += 1;
			try {
				session.pauseForGate();
			} catch (err) {
				this.log.warn(`pausing a camera session failed: ${err && err.message}`);
			}
		}
		if (n) this.log.warn(`relay gate tripped - closed ${n} live camera session(s)`);
	}

	/** Process shutdown: sessions closed, pages told, the store written. */
	shutdown() {
		for (const session of this.sessions.values()) {
			try {
				session.close();
			} catch {
				// shutting down anyway
			}
		}
		this.sessions.clear();
		for (const set of this.viewers.values()) {
			for (const v of set) {
				try {
					v.ws.close(1001, "server shutting down");
				} catch {
					// gone
				}
			}
		}
		this.viewers.clear();
		if (this.changedTimer) this.timers.clearInterval(this.changedTimer);
		this.changedTimer = null;
		this.tickets.clear();
		return this.store ? this.store.flush().catch(() => {}) : Promise.resolve();
	}

	/** GET /camera/stats and the `camera` section of /stats. */
	stats() {
		this._pruneTickets();
		const bots = {};
		const ids = new Set([...this.sessions.keys(), ...this.viewers.keys()]);
		let sessions = 0;
		for (const botId of ids) {
			const session = this.sessions.get(botId);
			const live = !!(session && session.isLive());
			if (live) sessions += 1;
			bots[botId] = {
				status: session ? session.status : "idle",
				cameraId: session ? session.cameraId || session.wantCamera || null : null,
				viewers: this._viewersOf(botId).length,
				live: session ? session.viewers.size : 0,
				store: this.store ? this.store.stats(botId) : null,
			};
		}
		let viewers = 0;
		for (const set of this.viewers.values()) viewers += set.size;
		return { sessions, viewers, tickets: this.tickets.size, bots };
	}
}

// Every body is spread into the frame beside `t`; a null body (`body` when
// the character is not in the team list) becomes a bare {t}.
function wrap(body) {
	return body && typeof body === "object" ? body : {};
}

function scanMessage(code) {
	if (code === "not_turning") return "scan is for turning cameras: a drone or a fixed camera is not swept";
	if (code === "scanning") return "a scan is already running";
	return "the camera is not live";
}

// What a viewer outside the live session is told about it: a session that is
// live for others reads "idle" for them, with `watching` naming the camera and
// the people on it. Errors and idle pass through unchanged.
function bystanderState(body) {
	if (body.status !== "subscribed" && body.status !== "connecting") return body;
	return { status: "idle", controlFlags: 0, version: 0, viewers: [], log: body.log, watching: { cameraId: body.cameraId || null, viewers: body.viewers } };
}

// An HTTP answer on a raw upgrade socket, then hang up.
function refuseUpgrade(socket, status, body) {
	const text = JSON.stringify(body);
	const reason = { 400: "Bad Request", 401: "Unauthorized", 404: "Not Found" }[status] || "Error";
	try {
		socket.write(
			`HTTP/1.1 ${status} ${reason}\r\n` +
				"Content-Type: application/json; charset=utf-8\r\n" +
				`Content-Length: ${Buffer.byteLength(text)}\r\n` +
				"Connection: close\r\n\r\n" +
				text,
		);
	} catch {
		// the client is gone
	}
	socket.destroy();
}

module.exports = {
	CameraHub,
	parseClientMessage,
	refuseUpgrade,
	bystanderState,
	TICKET_TTL_MS,
	MAX_FRAME_BYTES,
	MAX_BUFFERED_BYTES,
	MAX_CELLS_PER_REQUEST,
	CHANGED_EVERY_MS,
};
