const RustPlusBot = require("../rustplus/RustPlusBot.js");
const MapFeed = require("./MapFeed.js");
const {
	buildDashboardSnapshot,
	mapVersionOf,
	mapMetaOf,
} = require("./dashboardSnapshot.js");
const { RustMapsLinks } = require("./rustmapsLink.js");
const { deviceRows, groupCount } = require("./devicesSnapshot.js");
const { rollupServers } = require("./serverRollup.js");
const { connectionUptime } = require("../fcm/mcsHeartbeat.js");
const { makeLog } = require("../util/log.js");
const { TokenBucket } = require("../util/tokenBucket.js");
const {
	parseEgressEndpoints,
	EgressPool,
} = require("../rustplus/egressPool.js");
const { SocksProxyAgent } = require("socks-proxy-agent");
const { RelayGate, gateSettingsFromEnv } = require("../rustplus/relayGate.js");
const { CameraHub } = require("../camera/cameraHub.js");
const { createCameraStoreFromEnv } = require("../camera/cameraStore.js");
const { TokenRefusals } = require("../rustplus/authTokens.js");
const { serverKeyOf, decodeAuthToken } = require("../rustplus/relayRoute.js");
const {
	pushRegister,
	registerRustPlusCredentials,
	DEVICE_ID,
} = require("../fcm/fcmRegister.js");

const log = makeLog("manager");

// How often an unreadable relay-gate state is re-read from the backend, and how
// often a trip the backend has not acknowledged yet is re-sent.
const RELAY_GATE_RETRY_MS = 30 * 1000;

// Where an FCM push says it came from, for log lines: the relay id when the
// push carries one, plus the ip(:port) when it carries that too.
function pushWhere(body) {
	const b = body || {};
	const parts = [];
	if (b.id) parts.push(`relay:${b.id}`);
	if (b.ip) parts.push(b.port ? `${b.ip}:${b.port}` : String(b.ip));
	return parts.length ? parts.join(" ") : "no server id or ip";
}

class BotManager {
	runningServers = {};
	// userId -> live FCM client. Only ever holds CONNECTED clients.
	fcmConnections = {};
	// userId -> in-flight start promise, so concurrent "on" pushes coalesce
	// instead of each building a client (see startFCMConnection).
	fcmStarting = {};
	// userId -> identity token for the current start attempt. A stop, or a newer
	// start, clears it so an older connect that finishes late is discarded rather
	// than installed.
	fcmStartTokens = {};
	discordConnections = {};
	// serverKey (ip:port) -> shared MapFeed. One map fetch per GAME SERVER
	// regardless of how many bots run on it.
	mapFeeds = {};
	// rustmaps.com link-out for the live map, resolved out of BattleMetrics'
	// own payload and cached per wipe (see rustmapsLink.js). Process-wide like
	// mapImageCache.
	rustmapsLinks = new RustMapsLinks({ log: makeLog("rustmaps") });
	// channelId -> traffic budget for the Discord bridge. Only ever keyed on a
	// channel that resolves to a running bot, so it cannot be grown by a caller.
	discordBudgets = {};
	// channelId -> when we last told that channel it was going too fast.
	discordThrottleNoticeAt = {};

	// `opts.pushRegister` is injectable for tests; the default is the real
	// companion-rust.facepunch.com call (fcm/fcmRegister.js).
	constructor(opts = {}) {
		// Which source IP each bot's Rust+ socket leaves through. Extra IPs
		// arrive as SOCKS5 proxies in EGRESS_PROXIES; unset = direct-only and
		// everything behaves exactly as before the pool existed. Capacity per
		// endpoint is the measured 5-sockets-per-source-IP game-server ceiling;
		// EGRESS_CAPACITY_PER_ENDPOINT overrides it for TESTING only (a low
		// value makes the spill reachable with two bots instead of six).
		const capacity =
			Number(process.env.EGRESS_CAPACITY_PER_ENDPOINT) > 0
				? Number(process.env.EGRESS_CAPACITY_PER_ENDPOINT)
				: RustPlusBot.MAX_CONNECTIONS_PER_IP;
		this.egressPool = new EgressPool(
			parseEgressEndpoints(process.env.EGRESS_PROXIES),
			capacity,
		);
		// endpoint id -> one shared SocksProxyAgent; sockets are per-dial, the
		// agent just carries the proxy target, so per-endpoint reuse is safe.
		this.egressAgents = {};
		if (this.egressPool.endpoints.length > 1) {
			log.info(
				`egress pool: ${this.egressPool.endpoints.map((e) => e.id).join(", ")} ` +
					`(${this.egressPool.capacity} sockets per endpoint per game server)`,
			);
		}
		// The relay dead switch + its stack-wide budgets (docs/rustplus-relay.md
		// section 4). Starts CLOSED until loadRelayGate() has read the persisted
		// state from the backend.
		this.relayGate = new RelayGate(gateSettingsFromEnv());
		// Refusal marks for account tokens, keyed (steamId, iss): a refused token
		// is never dialled by ANY bot. The tokens themselves live on each bot.
		this.tokenRefusals = new TokenRefusals();
		this.warnedTokenWithoutBotIds = false;
		this.pushRegister = opts.pushRegister || pushRegister;
		// The link flow's FCM + Expo + push/register sequence; injectable so a
		// test can run linkRustPlus without Google, Expo or Facepunch.
		this.registerCredentials = opts.registerCredentials || registerRustPlusCredentials;
		this.relayGateLoadTimer = null;
		this.relayTripPersistTimer = null;
		// "<steamId>:<iss>" -> {steamId, iss, status, queuedAt, held, delivered,
		// inflight}: relay 403s for the backend, once per token per process,
		// HELD for a gate window first (see reportAuthTokenRejected).
		this.tokenRejectionReports = new Map();
		this.tokenRejectionTimer = null;
		// channelId -> last "bot not connected" notice (Discord), throttled.
		this.notConnectedNoticeAt = {};
		// The camera page (docs/camera.md): tickets, the browser websocket,
		// live sessions on their own relay sockets under the same gate, and
		// the store of what was seen. Starts no timer until someone connects.
		this.camera = new CameraHub({
			store: createCameraStoreFromEnv(process.env, { log: makeLog("camera:store") }),
			relay: {
				gate: this.relayGate,
				refusals: this.tokenRefusals,
				noteFailure: (evt) => this.noteRelayFailure(evt),
				reportRejected: (claims) => this.reportAuthTokenRejected(claims),
			},
		});
	}

	// RustPlusBot.initConnection asks here on every (re)dial; assignment is
	// sticky per bot so a reconnect keeps its IP (see egressPool.js).
	egressFor(botId, serverKey) {
		const { endpoint, overflow } = this.egressPool.assign(botId, serverKey);
		if (overflow) {
			log.warn(
				`egress: every endpoint at capacity for ${serverKey} - assigning ` +
					`${endpoint.id} anyway; the game server will refuse the extra socket`,
			);
		}
		if (!endpoint.url) return { id: endpoint.id, agent: null };
		this.egressAgents[endpoint.id] ??= new SocksProxyAgent(endpoint.url);
		return { id: endpoint.id, agent: this.egressAgents[endpoint.id] };
	}

	// Called from RustPlusBot.stop() — the one terminal teardown path — so a
	// stopped bot's slot frees no matter who initiated the stop.
	egressRelease(botId) {
		this.egressPool.release(botId);
	}

	// --- Facepunch relay (docs/rustplus-relay.md) -------------------------
	//
	// The gate's DECISIONS are pure (rustplus/relayGate.js); its side effects
	// live here: closing relay sockets when it trips, persisting the trip to
	// the backend (which raises CRITICAL relay.gate-tripped), reading the
	// persisted state at boot, and resuming relay bots on a re-arm.

	relayBots() {
		return Object.values(this.runningServers).filter((b) => b && b.serverId);
	}

	// RustPlusBot.stop() frees the bot's account socket slot here.
	relayRelease(botId) {
		this.relayGate.releaseSocket(botId);
	}

	// Every gate-counting answer from the relay (a bot's dial) or from
	// push/register (a refresh, as pseudo-bot `refresh:<steamId>`).
	noteRelayFailure({ botId, steamId, kind, status }) {
		const result = this.relayGate.record({ botId, steamId, kind, status });
		log.warn(
			`relay gate event: ${kind} (HTTP ${status ?? "?"}) from ${botId} ` +
				`(steam ${steamId || "?"})${result.justTripped ? " - TRIPS THE GATE" : ""}`,
		);
		if (result.justTripped) this.onRelayGateTripped(result.reason);
		return result;
	}

	onRelayGateTripped(reason) {
		log.error(
			`RELAY GATE TRIPPED: ${reason} - closing every relay socket; no request to ` +
				"companion-rust.facepunch.com (relay dials, token refresh, history) until an " +
				"operator re-arms it. Direct-route bots are unaffected.",
		);
		// Refusals still held were part of this incident (a relay-wide 403 is
		// our problem, not every user's token): never tell the backend, and
		// undo their in-memory marks so those bots redial after a re-arm.
		this.dropHeldTokenReports();
		// Deferred: this can run inside a bot's own socket 'error' handler, and
		// tearing sockets down from inside that emit is asking for trouble. Each
		// pause is contained: this runs on the bare event loop, where a throw is
		// a fatal uncaughtException for every tenant. The running-bot list does
		// not change (paused bots stay running), so no status push is needed.
		setImmediate(() => {
			// Camera sessions are relay sockets too.
			try {
				if (this.camera) this.camera.onRelayGateTripped();
			} catch (err) {
				log.warn("closing camera sessions failed:", err && err.message);
			}
			for (const bot of this.relayBots()) {
				try {
					bot.pauseForRelayGate();
				} catch (err) {
					log.warn(`pausing relay bot ${bot.botId} failed:`, err && err.message);
				}
			}
		});
		this.persistRelayTrip();
	}

	// POST /system/relayGate/trip, re-sent every 30s until the backend has it
	// (or an operator re-armed in the meantime).
	persistRelayTrip() {
		if (this.relayTripPersistTimer) {
			clearTimeout(this.relayTripPersistTimer);
			this.relayTripPersistTimer = null;
		}
		if (!this.relayGate.tripped) return;
		const retry = () => {
			if (!this.relayGate.tripped) return;
			this.relayTripPersistTimer = setTimeout(
				() => this.persistRelayTrip(),
				RELAY_GATE_RETRY_MS,
			);
			if (this.relayTripPersistTimer.unref) this.relayTripPersistTimer.unref();
		};
		if (!this.rest || typeof this.rest.relayGateTrip !== "function") return retry();
		const snap = this.relayGate.snapshot();
		Promise.resolve(this.rest.relayGateTrip(snap.reason, snap.events)).then(
			(ok) => {
				if (ok) {
					log.info("relay gate trip persisted to the backend");
					return;
				}
				log.warn("relay gate trip NOT persisted yet - retrying in 30s");
				retry();
			},
			() => retry(),
		);
	}

	// POST /relay/trip (admin, manual).
	tripRelayGate(reason) {
		if (this.relayGate.trip(reason)) this.onRelayGateTripped(this.relayGate.reason);
		return this.relayGate.snapshot();
	}

	// POST /relay/rearm — the backend has already cleared its copy. The only
	// way back; nothing re-arms on a timer.
	rearmRelayGate() {
		if (this.relayGate.isOpen()) {
			log.info("relay gate re-arm on an open gate - nothing to do");
			return this.relayGate.snapshot();
		}
		const was = this.relayGate.tripped ? this.relayGate.reason : null;
		this.relayGate.rearm();
		if (this.relayTripPersistTimer) {
			clearTimeout(this.relayTripPersistTimer);
			this.relayTripPersistTimer = null;
		}
		const bots = this.relayBots();
		log.warn(
			`relay gate RE-ARMED${was ? ` (was: ${was})` : ""} - ${bots.length} relay bot(s) ` +
				"redial through the dial budget",
		);
		for (const bot of bots) {
			try {
				bot.resumeAfterRelayGate();
			} catch (err) {
				log.warn(`resuming relay bot ${bot.botId} failed:`, err.message);
			}
		}
		return this.relayGate.snapshot();
	}

	relayGateSnapshot() {
		return this.relayGate.snapshot();
	}

	// Boot: read the persisted gate (GET /system/relayGate) before any relay
	// traffic. Unreadable -> stay CLOSED and retry every 30s. Resolves true
	// once read.
	loadRelayGate() {
		if (this.relayGateLoadTimer) {
			clearTimeout(this.relayGateLoadTimer);
			this.relayGateLoadTimer = null;
		}
		const retry = (why) => {
			log.warn(`relay gate state unreadable (${why}) - relay stays CLOSED, retrying in 30s`);
			this.relayGateLoadTimer = setTimeout(() => this.loadRelayGate(), RELAY_GATE_RETRY_MS);
			if (this.relayGateLoadTimer.unref) this.relayGateLoadTimer.unref();
			return false;
		};
		if (!this.rest || typeof this.rest.getRelayGate !== "function") {
			return Promise.resolve(retry("no backend client"));
		}
		return Promise.resolve()
			.then(() => this.rest.getRelayGate())
			.then(
				(state) => {
					// Only an answer that SAYS whether it is tripped counts as read.
					// A 200 with an empty or odd body used to load as "open".
					if (!state || typeof state !== "object" || typeof state.tripped !== "boolean") {
						return retry("answer has no boolean `tripped`");
					}
					const wasOpen = this.relayGate.isOpen();
					const tripped = this.relayGate.load(state);
					if (tripped) {
						log.warn(
							`relay gate read from the backend: TRIPPED (${this.relayGate.reason}) - ` +
								"relay bots stay paused until an operator re-arms it",
						);
					} else {
						log.info("relay gate read from the backend: open");
					}
					for (const bot of this.relayBots()) {
						try {
							if (tripped) bot.pauseForRelayGate();
							else if (!wasOpen) bot.resumeAfterRelayGate();
						} catch (err) {
							log.warn(`relay bot ${bot.botId} gate update failed:`, err && err.message);
						}
					}
					return true;
				},
				(err) => retry((err && err.message) || "error"),
			);
	}

	/**
	 * POST /user/authToken {token, botIds}: the backend hands THESE bots this
	 * token (after a link or a refresh). Applied only to running bots in the
	 * list whose Steam account (playerId) is the token's steamId claim; that
	 * wakes any of them parked on relink_needed. A body without botIds is
	 * accepted but applies to no bot: tokens are per bot, and node never
	 * guesses which bots a token is for (that is the backend's owner rule).
	 * Returns {ok, steamId, applied, skipped}. Never logs the token.
	 */
	applyAuthToken(token, botIds) {
		const claims = decodeAuthToken(token);
		if (!claims) return { ok: false, steamId: null, applied: [], skipped: [] };
		if (!Array.isArray(botIds)) {
			if (!this.warnedTokenWithoutBotIds) {
				this.warnedTokenWithoutBotIds = true;
				log.warn(
					"POST /user/authToken without botIds - applied to no bot " +
						"(the backend names the bots a token is for; logged once)",
				);
			}
			return { ok: true, steamId: claims.steamId, applied: [], skipped: [] };
		}
		const applied = [];
		const skipped = [];
		for (const raw of botIds) {
			const botId = String(raw);
			const bot = this.runningServers[botId];
			if (!bot) {
				skipped.push({ botId, reason: "not_running" });
				continue;
			}
			if (String(bot.playerId) !== claims.steamId) {
				skipped.push({ botId, reason: "steam_mismatch" });
				continue;
			}
			try {
				bot.setAuthToken(token);
				applied.push(botId);
			} catch (err) {
				skipped.push({ botId, reason: "error" });
				log.warn(`applying a token to bot ${botId} failed:`, err && err.message);
			}
		}
		log.info(
			`auth token for steam ${claims.steamId} (expires ${new Date(claims.exp * 1000).toISOString()}) ` +
				`applied to ${applied.length} bot(s)` +
				(skipped.length ? `, skipped ${skipped.map((x) => `${x.botId}:${x.reason}`).join(",")}` : ""),
		);
		return { ok: true, steamId: claims.steamId, applied, skipped };
	}

	/**
	 * The relay refused (403) an account token we believed valid: tell OUR
	 * backend (POST /system/authTokenRejected {steamId, iss, status}) so it marks
	 * that token rejected and sends authToken: null on /bots/start for the
	 * account from then on, which keeps a node restart from dialling the same
	 * refused token again (the in-memory refusal mark does not survive one).
	 *
	 * HELD for one gate window (RELAY_GATE_WINDOW_MS) first: a relay-wide 403
	 * (a WAF block, a protocol change) refuses every token at once, and telling
	 * the backend each of them would have every affected user told to re-link
	 * for OUR problem. If the gate trips while a report is held, it is dropped
	 * (dropHeldTokenReports). Once released, delivery is gate-independent (it
	 * is our backend, not Facepunch) and retried every 30s until 2xx.
	 *
	 * Once per (steamId, iss) per process. No iss = no report (the backend
	 * could not tell the token from the account's next one). Takes claims
	 * only, so the token cannot end up in a log line or a body. Returns true
	 * when this call queued a new report.
	 */
	reportAuthTokenRejected({ steamId, iss, status }) {
		if (!steamId || iss == null || !Number.isFinite(Number(iss))) return false;
		// An answer that lands while the gate is tripped is part of the incident:
		// not reported, and its refusal mark undone right here (the same thing
		// the trip does for held reports), or the bot would sit on relink_needed
		// after the re-arm for a refusal that was never the token's.
		if (this.relayGate.tripped) {
			this.tokenRefusals.clear(steamId, iss);
			return false;
		}
		const key = `${steamId}:${Number(iss)}`;
		if (this.tokenRejectionReports.has(key)) return false;
		this.tokenRejectionReports.set(key, {
			steamId: String(steamId),
			iss: Number(iss),
			status: Number(status),
			queuedAt: Date.now(),
			held: true,
			delivered: false,
			inflight: false,
		});
		log.warn(
			`relay refused the account token of steam ${steamId} (iss ${iss}, HTTP ${status}) - ` +
				`holding the report for ${Math.round(this.relayGate.windowMs / 60000)} min, then telling the backend`,
		);
		this.scheduleTokenRejectionTick();
		return true;
	}

	// Release every held report whose window passed without a trip, send every
	// released one not yet delivered, and re-arm the timer. `now` injectable.
	tokenRejectionTick(now = Date.now()) {
		if (this.tokenRejectionTimer) {
			clearTimeout(this.tokenRejectionTimer);
			this.tokenRejectionTimer = null;
		}
		if (!this.relayGate.tripped) {
			for (const report of this.tokenRejectionReports.values()) {
				if (report.held && now - report.queuedAt >= this.relayGate.windowMs) {
					report.held = false;
				}
			}
		}
		this.sendReleasedTokenReports();
		this.scheduleTokenRejectionTick(now);
	}

	sendReleasedTokenReports() {
		const ready = [...this.tokenRejectionReports.values()].filter(
			(r) => !r.held && !r.delivered && !r.inflight,
		);
		if (ready.length === 0) return;
		if (!this.rest || typeof this.rest.reportAuthTokenRejected !== "function") return;
		for (const report of ready) {
			report.inflight = true;
			Promise.resolve()
				.then(() => this.rest.reportAuthTokenRejected(report.steamId, report.iss, report.status))
				.then(
					(ok) => ok === true,
					() => false,
				)
				.then((ok) => {
					report.inflight = false;
					if (ok) {
						report.delivered = true;
						log.info(
							`backend has the relay refusal for steam ${report.steamId} (iss ${report.iss})`,
						);
					}
					this.scheduleTokenRejectionTick();
				});
		}
	}

	// One timer for all reports: the earliest held release, or 30s for a
	// released report whose send failed.
	scheduleTokenRejectionTick(now = Date.now()) {
		if (this.tokenRejectionTimer) {
			clearTimeout(this.tokenRejectionTimer);
			this.tokenRejectionTimer = null;
		}
		let wait = Infinity;
		for (const r of this.tokenRejectionReports.values()) {
			if (r.delivered || r.inflight) continue;
			if (r.held) wait = Math.min(wait, r.queuedAt + this.relayGate.windowMs - now);
			else wait = Math.min(wait, RELAY_GATE_RETRY_MS);
		}
		if (!Number.isFinite(wait)) return;
		this.tokenRejectionTimer = setTimeout(
			() => {
				this.tokenRejectionTimer = null;
				this.tokenRejectionTick();
			},
			Math.max(1000, wait),
		);
		if (this.tokenRejectionTimer.unref) this.tokenRejectionTimer.unref();
	}

	// The gate tripped: every still-held report goes, and its token's refusal
	// mark with it. Released ones (they survived a full window) keep sending.
	dropHeldTokenReports() {
		let dropped = 0;
		for (const [key, report] of this.tokenRejectionReports) {
			if (!report.held) continue;
			this.tokenRejectionReports.delete(key);
			this.tokenRefusals.clear(report.steamId, report.iss);
			dropped += 1;
		}
		if (dropped) {
			log.warn(
				`relay gate tripped with ${dropped} token refusal report(s) still held - dropped; ` +
					"those tokens are not reported and will be retried after a re-arm",
			);
		}
		this.scheduleTokenRejectionTick();
	}

	/**
	 * POST /user/refreshAuthToken (docs/rustplus-relay.md section 6). Answers
	 * {status, body}:
	 *   200 {token}                 Facepunch issued a fresh 14-day token
	 *   400                         missing fields / unreadable token
	 *   403                         token expired, or Facepunch refused it
	 *   409 {error:"device_mismatch"} not this stack's FCM device id
	 *   429                         Facepunch rate limited the refresh
	 *   502                         Facepunch unreachable / unexpected answer
	 *   503 {error:"gate_closed"}   relay gate closed: zero Facepunch calls
	 * The device check is load-bearing: dev's Mongo holds copies of prod's
	 * credentials, and re-registering a prod expo token under dev's device id
	 * would make Facepunch deliver that account's pushes twice to prod.
	 */
	async refreshAuthToken({ authToken, expoPushToken, deviceId } = {}) {
		if (!authToken || !expoPushToken) {
			return { status: 400, body: { error: "authToken and expoPushToken required" } };
		}
		if (!this.relayGate.isOpen()) return { status: 503, body: { error: "gate_closed" } };
		const credentialsDevice = deviceId || "rustplus-mono";
		if (credentialsDevice !== DEVICE_ID) {
			return { status: 409, body: { error: "device_mismatch" } };
		}
		const claims = decodeAuthToken(authToken);
		if (!claims) return { status: 400, body: { error: "unreadable_token" } };
		if (claims.exp * 1000 <= Date.now()) {
			return { status: 403, body: { error: "token_expired" } };
		}
		const pseudoBot = `refresh:${claims.steamId}`;
		// Its own pool (the link flow has another): over it nothing reaches
		// Facepunch, so no gate count either.
		if (!this.relayGate.tryPushRegister("refresh")) {
			log.warn(`token refresh for steam ${claims.steamId}: push/register budget spent - not calling Facepunch`);
			return { status: 429, body: { error: "budget" } };
		}
		let res;
		try {
			res = await this.pushRegister(authToken, expoPushToken);
		} catch (err) {
			log.warn(
				`token refresh for steam ${claims.steamId}: push/register unreachable (${err && err.message})`,
			);
			return { status: 502, body: { error: "upstream_unreachable" } };
		}
		const status = Number(res && res.status) || 0;
		if (res && res.ok) {
			if (!res.token) {
				log.warn(`token refresh for steam ${claims.steamId}: 200 without a token`);
				return { status: 502, body: { error: "no_token_in_response" } };
			}
			// Not applied here: the backend saves it and pushes it back through
			// POST /user/authToken {token, botIds}, naming the bots it is for.
			log.info(`token refresh for steam ${claims.steamId}: ok`);
			return { status: 200, body: { token: res.token } };
		}
		log.warn(`token refresh for steam ${claims.steamId}: push/register answered HTTP ${status}`);
		if (status === 429) {
			this.noteRelayFailure({ botId: pseudoBot, steamId: claims.steamId, kind: "429", status });
			return { status: 429, body: { error: "rate_limited" } };
		}
		if (status >= 400 && status < 500) {
			this.noteRelayFailure({
				botId: pseudoBot,
				steamId: claims.steamId,
				kind: "refusal",
				status,
			});
			if (status === 401 || status === 403) {
				// Facepunch just refused this exact token: no bot holding a copy
				// dials it again, not even before the backend's next push.
				this.tokenRefusals.mark(authToken, status);
				return { status: 403, body: { error: "token_rejected" } };
			}
			return { status: 502, body: { error: `facepunch_${status}` } };
		}
		return { status: 502, body: { error: `facepunch_${status || "error"}` } };
	}

	/**
	 * POST /user/fcmRegister, the "Link with Rust+" flow: FCM device + Expo
	 * token + push/register. Answers {status, body, error?}:
	 *   200 credentials blob (with device_id)
	 *   429 {error:"budget"}       the link pool's push/register budget is
	 *                              spent (no Facepunch call, no gate count)
	 *   503 {error:"gate_closed"}  relay gate closed (zero Facepunch calls)
	 *   500 {error:"fcm register failed"}  anything else (as before)
	 *
	 * ONLY a Facepunch 429 counts toward the relay gate (as pseudo-bot
	 * `link:<userId>`). The link flow is user-driven: a 401/403/other 4xx here
	 * is a junk or stale token, and counting it under the token's own (self-
	 * claimed) Steam id let three junk link attempts across two claimed ids
	 * trip the gate for everyone. And "Facepunch" means the push/register call
	 * itself (`err.facepunch`, tagged in fcmRegister.js): the Firebase, GCM and
	 * Expo steps before it throw errors with an HTTP status too.
	 * The returned token is NOT applied here: the backend saves it and pushes
	 * it back through POST /user/authToken {token, botIds}.
	 */
	async linkRustPlus(authToken, userId) {
		if (!this.relayGate.isOpen()) return { status: 503, body: { error: "gate_closed" } };
		// Asked before Google and Expo are bothered; spent at the actual call.
		if (!this.relayGate.tryPushRegister("link", { consume: false })) {
			return { status: 429, body: { error: "budget" } };
		}
		const pseudoBot = `link:${userId || "unknown"}`;
		const guarded = async (token, expoPushToken) => {
			// Re-checked at the moment of the call: the FCM/Expo steps before it
			// take seconds, and the gate can trip or the budget run out meanwhile.
			if (!this.relayGate.isOpen()) {
				throw Object.assign(new Error("relay gate closed"), { gateClosed: true });
			}
			if (!this.relayGate.tryPushRegister("link")) {
				throw Object.assign(new Error("push/register budget spent"), { budget: true });
			}
			return this.pushRegister(token, expoPushToken);
		};
		try {
			const credentials = await this.registerCredentials(authToken, guarded);
			return { status: 200, body: credentials };
		} catch (err) {
			if (err && err.gateClosed) return { status: 503, body: { error: "gate_closed" } };
			if (err && err.budget) return { status: 429, body: { error: "budget" } };
			if (err && err.facepunch === true && Number(err.status) === 429) {
				this.noteRelayFailure({ botId: pseudoBot, steamId: null, kind: "429", status: 429 });
			}
			return {
				status: 500,
				body: { error: "fcm register failed" },
				error: err,
			};
		}
	}

	// Is this bot's socket up right now? (Not the conn state: a just-opened
	// relay socket is good enough to carry a command.)
	botSocketUp(bot) {
		return !!(bot && bot.rustplus && bot.rustplus.websocket && bot.rustplus.isConnected());
	}

	// Commands from Discord/web against a bot with no live socket (relay_paused,
	// relink_needed, parked, mid-redial) used to reach a handler that called a
	// torn-down socket and threw into an Express 500. They now answer
	// "not_connected", and a bound channel hears it once per 30s.
	static NOT_CONNECTED_NOTICE_MS = 30000;
	noteNotConnected(channelId) {
		if (!channelId) return;
		this.notConnectedNoticeAt = this.notConnectedNoticeAt || {};
		const now = Date.now();
		if (now - (this.notConnectedNoticeAt[channelId] || 0) < BotManager.NOT_CONNECTED_NOTICE_MS) return;
		this.notConnectedNoticeAt[channelId] = now;
		this.sendMessageToBoundChannels(
			channelId,
			"The bot is not connected to the game server right now, so that did not go through.",
		);
	}

	// GET /bots/connections: {botId: conn} for every running bot.
	getConnections() {
		const out = {};
		for (const [botId, bot] of Object.entries(this.runningServers)) {
			if (!bot) continue;
			out[botId] = typeof bot.connSnapshot === "function" ? bot.connSnapshot() : null;
		}
		return out;
	}

	// One-line health snapshot for the heartbeat in index.js.
	//
	// It counts live TRACKER POLLS and MAP FEEDS independently of bots on purpose:
	// those are the things that used to outlive the bot that owned them. If `trackers`
	// ever exceeds `bots`, or `feeds` exceeds the number of distinct servers, something
	// leaked a timer — and the heartbeat makes that visible in the log within 5 minutes
	// instead of never.
	health() {
		const bots = Object.values(this.runningServers).filter(Boolean);
		const connected = bots.filter(
			(b) => b.rustplus && b.rustplus.websocket && b.rustplus.isConnected(),
		).length;
		const trackers = bots.filter(
			(b) => b.playerTracker && b.playerTracker.interval,
		).length;
		const feeds = Object.values(this.mapFeeds).filter(
			(f) => f && f.interval,
		).length;
		const timers = bots.reduce(
			(n, b) => n + (b.timers ? b.timers.size : 0),
			0,
		);
		return {
			bots: bots.length,
			connected,
			down: bots.length - connected,
			trackers,
			feeds,
			timers,
			fcm: Object.keys(this.fcmConnections).length,
			// Counted separately because they used to be assumed equal: `fcm` is how
			// many listeners we THINK we have, `fcmLive` is how many hold a connected
			// socket. A heartbeat reading fcm=3 fcmLive=0 is the line that would have
			// ended the 2026-07-22 hunt in seconds.
			fcmLive: Object.values(this.fcmConnections).filter((c) => c && c.rpmLive)
				.length,
			// open / tripped / unread (closed until the backend's copy is read).
			relayGate: this.relayGate.isOpen()
				? "open"
				: this.relayGate.tripped
					? "tripped"
					: "unread",
			relayBots: bots.filter((b) => b.serverId).length,
		};
	}

	getMapFeed(serverKey) {
		if (!this.mapFeeds[serverKey]) {
			this.mapFeeds[serverKey] = new MapFeed(serverKey);
		}
		return this.mapFeeds[serverKey];
	}

	releaseMapFeed(bot) {
		const key = serverKeyOf(bot);
		const feed = this.mapFeeds[key];
		if (!feed) return;
		feed.unsubscribe(bot);
		if (feed.size === 0) delete this.mapFeeds[key];
	}

	setWss(wss) {
		this.wss = wss;
	}

	setDiscord(discord) {
		this.discord = discord;
	}

	setRest(rest) {
		this.rest = rest;
	}

	setFCMListener(fcm) {
		this.fcm = fcm;
	}

	// Device registry lives in the backend (deviceId -> deviceName per bot). These
	// proxies resolve to booleans/data so callers only announce what actually persisted.
	addDevice(botId, deviceName, deviceId) {
		return this.rest.addDevice(botId, deviceId, deviceName);
	}

	removeDevice(botId, deviceId) {
		return this.rest.removeDevice(botId, deviceId);
	}

	clearDevices(botId) {
		return this.rest.clearDevices(botId);
	}

	// Device groups: { groupName -> { devices: [id], on: bool } } per bot.
	getDeviceGroups(botId) {
		return this.rest.getDeviceGroups(botId);
	}

	setDeviceGroups(botId, deviceGroups) {
		return this.rest.setDeviceGroups(botId, deviceGroups);
	}

	// Per-bot wipe fingerprint (see rustplus/wipeDetect.js): {} = no baseline yet,
	// undefined = backend unreachable.
	getWipeState(botId) {
		return this.rest.getWipeState(botId);
	}

	setWipeState(botId, wipeState) {
		return this.rest.setWipeState(botId, wipeState);
	}

	// Persisted !track list — proxied to the backend like devices.
	getTrackedPlayers(botId) {
		return this.rest.getTrackedPlayers(botId);
	}

	saveTrackedPlayers(botId, trackedPlayers) {
		this.rest.saveTrackedPlayers(botId, trackedPlayers);
	}

	// Persisted map groups (dashboard "add group") — same backend proxy contract.
	getTrackedGroups(botId) {
		return this.rest.getTrackedGroups(botId);
	}

	saveTrackedGroups(botId, trackedGroups) {
		this.rest.saveTrackedGroups(botId, trackedGroups);
	}

	// Full deviceId -> deviceName map for this bot (used by !upkeep to scan monitors).
	getDevices(botId) {
		return this.rest.getDevices(botId);
	}

	getCurrentStatus() {
		return this.getStatus();
	}

	sendStatusUpdate() {
		this.wss.sendStatusUpdate(this.getStatus());
	}

	// The backend re-pushes /bots/start for every cached running bot each time its
	// websocket to us reconnects. Starting must therefore be idempotent: stacking a
	// second RustPlusBot for the same botId leaves the old one's timers running
	// forever — every event/announcement sent N times (the server dedupes the copies,
	// which reads as "messages get refused"), Discord mirrored N times, and
	// BattleMetrics polled N times over (which got this host IP-banned).
	// `origin` says WHY this start happened — "ui" (dashboard/admin button), "fcm"
	// (a server pairing arrived), "restore" (backend re-pushing running bots after a
	// reconnect) or "unknown" from an older caller. It exists because every start
	// looks identical from outside: one "Rustbot started!" line in team chat, and no
	// way to tell a user pressing Start from a pairing landing. Working out which of
	// the two happened on 2026-07-22 took a full forensic pass over Mongo and still
	// ended ambiguous.
	//
	// `relay` = {serverId, name, authToken} from the same payload
	// (docs/rustplus-relay.md section 7). serverId set = relay route, and
	// serverIp/serverPort may then be null. authToken is THIS bot's token,
	// three ways:
	//   a string   this bot uses it (only if its steamId claim is `steam`;
	//              otherwise the bot holds none and reads relink_needed)
	//   null       this bot has no usable token (relink_needed), and NO other
	//              bot is touched, even on the same Steam account
	//   absent     keep the running instance's token (a fresh one has none)
	startServer(botId, serverIp, serverPort, steam, token, discordChannelId, teamTimesEnabled, lastTeamOnlineAt, teamLastOnline, origin, relay = {}) {
		const why = origin || "unknown";
		const serverId = (relay && relay.serverId) || null;
		const name = (relay && relay.name) || null;
		const tokenGiven = !!relay && relay.authToken !== undefined;
		const existing = this.runningServers[botId];
		if (existing) {
			// Re-pairing the same server issues fresh credentials (new playerToken):
			// the backend re-uses the bot doc and re-pushes /start, so a live instance
			// with STALE creds must be torn down and rebuilt — its reconnect loop
			// would otherwise keep dialing with the dead token forever. A bot that
			// just learned its relay id (a legacy bot re-paired on an updated
			// server) is a route change and rebuilds the same way.
			const credsChanged =
				String(existing.playerId) !== String(steam) ||
				String(existing.playerToken) !== String(token) ||
				String(existing.serverId || "") !== String(serverId || "");
			if (!credsChanged) {
				if (name) existing.storedName = name;
				if (tokenGiven) existing.setAuthToken(relay.authToken, { onUnusable: "clear" });
				log.info(
					`bot ${botId} start (origin=${why}) - already running with the same credentials, keeping existing instance`,
				);
				if (discordChannelId) existing.setDiscordChannel(discordChannelId);
				// The doc is authoritative for the persisted toggle (every in-chat
				// flip is pushed there) — re-apply so a failed persist can't drift.
				if (teamTimesEnabled !== undefined) {
					existing.teamTimesEnabled = !!teamTimesEnabled;
				}
				// lastTeamOnlineAt and teamLastOnline are deliberately NOT
				// re-applied: the running instance's in-memory clocks are fresher
				// than the doc (its stamps are throttled to 30-min heartbeats,
				// and this re-push happens on every backend reconnect).
				this.sendStatusUpdate();
				return;
			}
			// The rebuild is the one moment this bot cannot receive an FCM event: it is
			// out of runningServers between stop() and the assignment below, so a device
			// pairing landing in this window is dropped by botForFCMEvent. Say so, since
			// pairing a server and pairing its devices happen seconds apart in practice.
			log.info(
				`bot ${botId} start (origin=${why}) - credentials changed, tearing down and rebuilding ` +
					`(FCM events for this bot are dropped until it is back)`,
			);
			if (!discordChannelId) discordChannelId = existing.discordChannel;
			// Absent = keep the running instance's token across the rebuild.
			if (!tokenGiven) relay = { ...relay, authToken: existing.authToken || null };
			existing.stop();
		} else {
			log.info(`bot ${botId} start (origin=${why}) - fresh instance`);
		}
		this.runningServers[botId] = new RustPlusBot(
			botId,
			serverIp,
			serverPort,
			steam,
			token,
			this,
			discordChannelId,
			teamTimesEnabled,
			lastTeamOnlineAt,
			teamLastOnline,
			{ serverId, name, authToken: (relay && relay.authToken) || null },
		);
		this.sendStatusUpdate();
	}

	stopServer(botId) {
		if (this.runningServers[botId]) {
			this.runningServers[botId].stop();
			// delete, not = null. A nulled entry keeps its key forever, so the map
			// only ever grew: every health pass, status list and runtime snapshot
			// walks the full key set, and with public churn that set is unbounded
			// tombstones. Every consumer already guards with a truthiness check or
			// .filter(Boolean), so an absent key reads exactly like a null one.
			delete this.runningServers[botId];
			this.sendStatusUpdate();
		} else {
			log.warn("tried stopping unknown bot:", botId);
		}
	}

	// Graceful shutdown (SIGTERM from docker stop / redeploy): tear down every
	// Rust+ socket and FCM connection so the game servers see clean disconnects
	// instead of zombie sessions that linger into the next container's start.
	shutdown() {
		log.info("shutting down: stopping all bots and FCM listeners");
		for (const [botId, bot] of Object.entries(this.runningServers)) {
			if (!bot) continue;
			try {
				bot.stop();
			} catch (err) {
				log.warn(`stopping bot ${botId} failed:`, err.message);
			}
		}
		this.runningServers = {};
		// Redeploys are the one teardown nobody presses a button for, so say what
		// happened to each listener and why nothing is lost by it.
		//
		// Google does NOT end up believing we are still connected: `client.destroy()`
		// calls `socket.destroy()`, so the TCP connection is torn down by the kernel
		// and Google sees the close immediately. Even when it cannot be clean (a
		// SIGKILL, a dead host, a cut network), the worst case is that Google holds a
		// half-open stream until its own ~28-minute heartbeat reaps it — and pushes
		// aimed at it are BUFFERED, not dropped. We always log in with an empty
		// persistent-id list, so the next login replays the buffered tail; stalePush.js
		// is what stops that replay re-announcing old pairings and stale raid alarms.
		const fcmCount = Object.keys(this.fcmConnections).length;
		if (fcmCount) {
			log.info(
				`closing ${fcmCount} fcm listener(s) for shutdown/redeploy - the sockets close ` +
					`at the OS level so Google sees it at once; anything it buffers meanwhile ` +
					`replays on the next login`,
			);
		}
		for (const [userId, client] of Object.entries(this.fcmConnections)) {
			try {
				log.info(
					`fcm listener CLOSED for user ${userId} after ${connectionUptime(client)} - ` +
						`process shutdown/redeploy`,
				);
				client.destroy();
			} catch (err) {
				log.warn(`destroying FCM connection for ${userId} failed:`, err.message);
			}
		}
		this.fcmConnections = {};
		// Any start still connecting is now obsolete: dropping the tokens makes it
		// discard its client on arrival instead of registering a listener into a
		// process that is shutting down.
		this.fcmStartTokens = {};
		this.fcmStarting = {};
		if (this.relayGateLoadTimer) clearTimeout(this.relayGateLoadTimer);
		if (this.relayTripPersistTimer) clearTimeout(this.relayTripPersistTimer);
		if (this.tokenRejectionTimer) clearTimeout(this.tokenRejectionTimer);
		this.relayGateLoadTimer = null;
		this.relayTripPersistTimer = null;
		this.tokenRejectionTimer = null;
		// Camera sessions unsubscribe and close; dirty cells are written.
		try {
			if (this.camera) this.camera.shutdown();
		} catch (err) {
			log.warn("camera shutdown failed:", err && err.message);
		}
	}

	getServerName(botId) {
		// null both for an unknown bot and for one whose first getInfo hasn't
		// answered yet — callers (the backend's post-create name fetch) must not
		// persist a placeholder.
		const bot = this.runningServers[botId];
		return (bot && bot.serverName) || null;
	}

	getStatus() {
		// The null-filter is kept: stopServer deletes now, but a bot torn down by
		// an older code path (or mid-rebuild in startServer) can still leave one.
		return Object.keys(this.runningServers).filter(
			(id) => this.runningServers[id],
		);
	}

	// Runtime snapshot for the admin panel (backend proxies GET /stats here).
	// Everything read-only and cheap: no Rust+ or gateway calls are made.
	getRuntimeStats() {
		const bots = Object.entries(this.runningServers)
			.filter(([, bot]) => bot)
			.map(([botId, bot]) => {
				const tracker = bot.playerTracker;
				const conn =
					typeof bot.connSnapshot === "function" ? bot.connSnapshot() : null;
				return {
					botId,
					// `ip:port` for direct bots (unchanged), `relay:<serverId>` for relay ones.
					server: serverKeyOf(bot),
					serverName: bot.serverName,
					// How this bot reaches its server ("relay" / "direct" / "none"), its
					// relay id, and the one connection state (docs/rustplus-relay.md s5).
					route: typeof bot.routeOf === "function" ? bot.routeOf() : "direct",
					serverId: bot.serverId || null,
					conn,
					// This bot's token, as claims only (never the token).
					authTokenExp:
						typeof bot.authTokenClaims === "function" && bot.authTokenClaims()
							? bot.authTokenClaims().exp
							: null,
					// Which egress endpoint this bot's socket leaves through
					// ("direct" or a proxy label from EGRESS_PROXIES).
					egress: bot.egressId || "direct",
					wsConnected: !!(
						bot.rustplus &&
						bot.rustplus.websocket &&
						bot.rustplus.isConnected()
					),
					discordBound: !!bot.discordChannel,
					// 24h without a teammate online — feed released, BM poll paused,
					// team poll at 1/min (see rustplus/hibernation.js).
					hibernating: !!bot.hibernating,
					// The game server is refusing sends (message_not_sent) — some
					// servers block chat while the paired account is offline
					// (rustplus/chatMute.js). Announcements mirror to Discord.
					chatMuted: !!(bot.chatMute && bot.chatMute.active),
					chatMutedSince: (bot.chatMute && bot.chatMute.since) || null,
					// The game server refuses the PAIRING itself (getInfo -> not_found).
					// wsConnected stays true for these — Rust+ has no login, so the
					// socket is happy while every request is rejected. Without this
					// column such a bot is indistinguishable from a healthy one.
					pairingRejected: !!bot.pairingBroken,
					pairingError: bot.pairingBroken ? bot.pairing.error : null,
					pairingSince: bot.pairingBroken ? bot.pairing.since || null : null,
					trackedCount: tracker ? tracker.tracked.size : 0,
					bmServerId: tracker ? tracker.bmServerId : null,
					bmBlocked: tracker ? tracker.bmBlocked() : false,
					bmBlockKind: tracker ? tracker.bmBlockKind : null,
					// Rust+ API usage vs the game server's token buckets (apiLedger.js).
					rustplus: bot.apiLedger ? bot.apiLedger.snapshot() : null,
				};
			});
		return {
			now: Date.now(),
			bots,
			// Per GAME SERVER, which is the grain the scarce resources are keyed on.
			//
			// MEASURED 2026-07-29 against a real Rust server (build 2631, staging
			// branch, RCON + a connection sweep): the game server accepts exactly
			// **5 concurrent Rust+ websockets per SOURCE IP**, and refuses the 6th
			// outright — not a throttle, a rejected upgrade. Verified per-IP rather
			// than global by holding 5 from 127.0.0.1 while a second source address
			// opened more at the same time. `app.maxconnectionsperip` reads 5 but
			// editing it at runtime changes nothing, so treat 5 as fixed.
			//
			// Every bot is one websocket and every bot on this host shares one
			// egress IP, so `connections` here IS the platform's hard ceiling for
			// that server: at 5 it is full, and the only thing that raises it is a
			// second egress IP. That is why this rollup exists — the per-bot
			// `rustplus` snapshots above model the per-PLAYER token bucket, which
			// (at 5 bots x ~1.33 tok/s vs a 15 tok/s per-IP refill, ~44%) can never
			// be the binding limit. Count connections, not tokens.
			// The ceiling scales with the egress pool: each endpoint is its own
			// source IP, so capacity is 5 x endpoints (per-endpoint distribution
			// is in `egress.perServer` below and per-bot `egress` above).
			servers: rollupServers(
				bots,
				this.egressPool.capacity * this.egressPool.endpoints.length,
			),
			egress: this.egressPool.snapshot(),
			feeds: Object.entries(this.mapFeeds).map(([serverKey, feed]) => ({
				serverKey,
				subscribers: feed.size,
				delegateBotId: feed.delegateId,
				hasMap: !!feed.map,
			})),
			fcmConnections: Object.keys(this.fcmConnections).length,
			// The camera page: live sessions, viewers, per-bot store size.
			camera: this.camera ? this.camera.stats() : null,
			// The relay dead switch, its dial budget and per-account socket slots.
			// Account tokens appear as claims only (never the token).
			relayGate: { ...this.relayGate.snapshot(), refusedTokens: this.tokenRefusals.snapshot() },
			// Since the Discord split this.discord is the BRIDGE client, which
			// reports its own reachability (there is no discord.js Client in this
			// process to ask isReady()). Shape unchanged, so /admin/runtime and the
			// admin panel render exactly as before.
			discord:
				this.discord && typeof this.discord.status === "function"
					? this.discord.status()
					: { enabled: false, ready: false },
		};
	}

	sendNameUpdate(botId, newName) {
		return this.rest.sendNameUpdate(botId, newName);
	}

	// Persist the !teamtimes toggle (best-effort — same contract as logChat).
	setTeamTimes(botId, enabled) {
		if (this.rest && botId) this.rest.setTeamTimes(botId, enabled);
	}

	// Persist the hibernation clock's last-teammate-online stamp (best-effort;
	// throttled by the caller — see RustPlusBot.persistLastTeamOnline).
	setLastTeamOnline(botId, atMs) {
		if (this.rest && botId) this.rest.setLastTeamOnline(botId, atMs);
	}

	// Persist the per-member last-online map (web team panel "last online X
	// ago") — best-effort, throttled by the caller like the stamp above.
	saveTeamLastOnline(botId, map) {
		if (this.rest && botId) this.rest.saveTeamLastOnline(botId, map);
	}

	// FCM listener control. `desired` "on"/"off" is explicit and idempotent — the
	// backend enforces each user's persisted listener state on every reconnect, so
	// "on" while already listening must NOT flip it off (the old toggle semantics
	// did exactly that; they remain the fallback when `desired` is omitted).
	// Returns the resulting state: true = listening.
	async fcmListen(androidId, securityToken, userId, desired) {
		const existing = this.fcmConnections[userId];
		const running = !!existing;

		if (desired === "on") {
			// "A client object exists" is not "a listener works". Holding a client whose
			// socket is dead used to make every later "on" a no-op — the backend re-pushes
			// the desired state on each reconnect, and that re-push could never heal
			// anything, so a dead listener stayed dead until a relink or a redeploy.
			if (running && existing.rpmLive !== false) return true;
			if (running) {
				log.warn(
					`fcm listener for user ${userId} is present but DISCONNECTED - rebuilding it`,
				);
				this.stopFCMConnection(
					userId,
					"rebuilding a listener whose socket was already dead",
				);
			}
			return this.startFCMConnection(androidId, securityToken, userId);
		}
		if (desired === "off") {
			if (running) {
				this.stopFCMConnection(userId, "switched OFF in the user's settings");
			}
			return false;
		}

		// Legacy toggle.
		if (running) {
			this.stopFCMConnection(userId, "toggled off (legacy toggle call)");
			return false;
		}
		return this.startFCMConnection(androidId, securityToken, userId);
	}

	async startFCMConnection(androidId, securityToken, userId) {
		// Coalesce concurrent starts.
		//
		// fcmListen's "is one already running?" check reads fcmConnections, but
		// this function only wrote to it AFTER awaiting the connect. So two
		// concurrent "on" pushes — the reconnect restore burst racing an off->on
		// flip, which is exactly when both happen — each saw "no listener", each
		// built a client, and the loser was orphaned: never in the map, so never
		// stoppable, but still subscribed to Firebase. Every pairing and raid alarm
		// was then handled twice, permanently, with a leaked socket behind it.
		//
		// Parking the in-flight promise before the first await is what makes the
		// second caller wait for the first instead of duplicating it. Kept in its
		// own map so fcmConnections still holds only real clients — health counts,
		// rpmLive checks and destroy() all read it.
		const inFlight = this.fcmStarting[userId];
		if (inFlight) return inFlight;

		// Identity for "is this start still the current one?" — a stop or a newer
		// start landing mid-connect must not be undone by this one finishing.
		const token = {};
		this.fcmStartTokens[userId] = token;

		const starting = this.fcm
			.startListener(androidId, securityToken, userId)
			.then((client) => {
				if (this.fcmStartTokens[userId] !== token) {
					log.warn(
						`fcm listener for user ${userId} was superseded while connecting - discarding it`,
					);
					this.destroyFcmClient(client);
					return false;
				}
				this.fcmConnections[userId] = client;
				return true;
			})
			.finally(() => {
				if (this.fcmStarting[userId] === starting) {
					delete this.fcmStarting[userId];
				}
			});

		this.fcmStarting[userId] = starting;
		return starting;
	}

	destroyFcmClient(client) {
		try {
			if (client && typeof client.destroy === "function") client.destroy();
		} catch (err) {
			log.warn("destroying fcm client failed:", err.message);
		}
	}

	// `reason` is required in spirit: every FCM teardown should say why, because
	// "the listener stopped" reads identically in the log whether the user turned
	// it off or something broke. These paths are all deliberate, so they log at
	// INFO — the WARN in FCMListener's disconnect handler is reserved for drops
	// nobody asked for. (An intentional destroy never reaches that handler:
	// push-receiver removes the socket's 'close' listener before destroying it.)
	stopFCMConnection(userId, reason = "requested, no reason given") {
		const client = this.fcmConnections[userId];
		log.info(
			`fcm listener STOPPED for user ${userId} after ${connectionUptime(client)} - ` +
				`${reason}. Deliberate, not a fault. Google buffers pairings and alarms ` +
				`for this registration and replays them whenever it next logs in.`,
		);
		// Invalidate any start still in flight, or it would install its client
		// straight after this stop and quietly resurrect the listener.
		delete this.fcmStartTokens[userId];
		this.destroyFcmClient(client);
		delete this.fcmConnections[userId];
	}

	// `relay` = {serverId, name} from the push (body.id / body.name). Pushes from
	// servers on the 2026-11-06 hotfix carry NO ip/port, so serverId is then the
	// only way the backend can match or create the bot.
	addBotFromFCM(serverIp, serverPort, steam, token, userId, relay = {}) {
		const serverId = (relay && relay.serverId) || null;
		const name = (relay && relay.name) || null;
		const where = pushWhere({ id: serverId, ip: serverIp, port: serverPort });
		log.info(
			`server pairing -> backend: ${where} for user ${userId} ` +
				`(creates the bot, or refreshes+restarts an existing one)`,
		);
		// The backend can refuse: a user at the per-user bot cap gets a 409. There
		// is nowhere to tell them — they are in the Companion app and no bot exists
		// to speak through — so say it in the log, which is where an operator will
		// look when someone reports "I paired and nothing happened".
		this.rest
			.addBotFromFCM(serverIp, serverPort, steam, token, userId, { serverId, name })
			.then((persisted) => {
				if (!persisted) {
					log.warn(
						`backend did not create a bot for ${where} (user ${userId}) - ` +
							`at the per-user bot limit, or the backend rejected it`,
					);
				}
			});
	}

	getFCMState(userId) {
		if (this.fcmConnections[userId]) {
			return true;
		}
		return false;
	}

	// A socket that has been down this long is not reconnecting, it is stuck.
	// push-receiver backs off to at most 15s between attempts, so anything past a
	// few minutes means the ladder itself is gone.
	static FCM_STUCK_MS = 5 * 60 * 1000;

	/**
	 * Users whose listener object exists but whose socket has been down too long.
	 *
	 * Pure so the rule is testable without sockets or timers. `getFCMState` says
	 * "listening" for any map entry at all, so this is the only thing that can
	 * tell the difference between a listener and the memory of one.
	 */
	stuckFcmUsers(now = Date.now()) {
		return Object.keys(this.fcmConnections).filter((userId) => {
			const client = this.fcmConnections[userId];
			return !!(
				client &&
				client.rpmLive === false &&
				client.rpmDeadSince &&
				now - client.rpmDeadSince > BotManager.FCM_STUCK_MS &&
				client.rpmCreds
			);
		});
	}

	/**
	 * Rebuild those listeners. The backstop for every way a client can end up
	 * dead-but-present: a dropped retry ladder (fcm/retryGuard.js covers the one
	 * we found), a rejection inside the library we have not seen yet, anything
	 * later. Until this existed the only healer was the backend's
	 * restoreFCMListeners, which runs on a node-bot to backend websocket
	 * reconnect — so on a stable stack a stuck listener stayed stuck until the
	 * next redeploy, while the settings UI said "listening" the whole time.
	 */
	sweepStuckFcmListeners(now = Date.now()) {
		const stuck = this.stuckFcmUsers(now);
		for (const userId of stuck) {
			const { androidId, securityToken } = this.fcmConnections[userId].rpmCreds;
			const downFor = Math.round((now - this.fcmConnections[userId].rpmDeadSince) / 60000);
			log.warn(
				`fcm listener for user ${userId} has had no socket for ${downFor}m - rebuilding it`,
			);
			this.stopFCMConnection(userId, "listener stuck with no socket");
			this.startFCMConnection(androidId, securityToken, userId);
		}
		return stuck.length;
	}

	setDiscordConnection(userId, guildId, channelId) {
		this.discordConnections[userId] = { guildId, channelId };
	}

	getDiscordConnection(userId) {
		return this.discordConnections[userId] || null;
	}

	removeDiscordConnection(userId) {
		delete this.discordConnections[userId];
	}

	// Returns true on success, false if the target bot isn't currently running.
	bindChannelToBot(botId, channelId) {
		const bot = this.runningServers[botId];
		if (!bot) return false;
		// One bot per channel: detach whatever bot is currently mirroring here
		// before binding the new one, so getBotByChannel never returns a stale bot.
		const current = this.getBotByChannel(channelId);
		if (current && current.botId !== botId) {
			current.setDiscordChannel("");
		}
		this.rest.bindChannelToBot(botId, channelId);
		bot.setDiscordChannel(channelId);
		return true;
	}

	// Push the live status embed to a bound channel's pinned panel (live status feature).
	updateStatusPanel(channelId, embed) {
		if (this.discord) this.discord.updateStatusPanel(channelId, embed);
	}

	sendMessageToBoundChannels(channelId, message) {
		// No-op when Discord is disabled (a stack run without DISCORD_TOKEN).
		if (this.discord) this.discord.sendMessageToBoundChannel(channelId, message);
	}

	// Append one line to the bot's persisted chat transcript (admin panel).
	// Best-effort by contract: the guard covers the setRest-not-yet-called boot
	// window; a dead backend is already absorbed by logChat's tryBool.
	logChat(botId, entry) {
		if (this.rest && botId) this.rest.logChat(botId, entry);
	}

	// Live team roster for the admin panel — a read-through of the team-info
	// poll every bot already runs. No extra Rust+ traffic, nothing enters the
	// chat cycle. null = bot not running or first poll still pending.
	getTeamSnapshot(botId) {
		const bot = this.runningServers[botId];
		if (!bot || !bot.teamInfo || !bot.teamInfo.members) return null;
		return {
			leaderSteamId: bot.teamInfo.leaderSteamId
				? String(bot.teamInfo.leaderSteamId)
				: null,
			members: bot.teamInfo.members.map((m) => ({
				steamId: String(m.steamId),
				name: m.name,
				isOnline: !!m.isOnline,
				isAlive: !!m.isAlive,
			})),
		};
	}

	// Paired devices for the admin panel's bot detail page — a read-through of
	// the same lazy scan the live dashboard uses (bot.deviceStates + groups
	// cache). The read KICKS the device half of the lazy refresh only, so an
	// admin watching this page pays the device scan (N tokens/min while open)
	// but not the live view's getTime/getInfo cadence. null = bot not running;
	// devices:null = no scan has landed yet (the kick fills it for the next poll).
	getDevicesSnapshot(botId) {
		const bot = this.runningServers[botId];
		if (!bot) return null;
		try {
			bot.maybeRefreshDeviceState();
		} catch (err) {
			/* cache refresh must never break the read */
		}
		return {
			scannedAt: bot.deviceStatesFetchedAt || null,
			devices: deviceRows(bot.deviceStates, bot.deviceGroupsCache),
			groupCount: groupCount(bot.deviceGroupsCache),
		};
	}

	// "Which of these bots has this Steam account in its live team?" — the
	// one-Rustbot-per-team rule and the FCM teammate routing both need this, and
	// both used to ask it ONE BOT AT A TIME over HTTP from the backend's request
	// thread (up to 20 sequential calls per alarm on a busy server — audit
	// 2026-07-27). Answered here from the team poll's in-memory state, so the
	// whole candidate list costs one call and zero Rust+ traffic.
	//
	// Candidate ORDER is preserved: the backend takes the first match as "the
	// team's bot", so the answer must not reshuffle its list. An empty/absent
	// list means "consider every running bot".
	botsWithTeamMember(steamId, botIds) {
		const wanted = String(steamId || "");
		if (!wanted) return [];
		const candidates =
			Array.isArray(botIds) && botIds.length > 0
				? botIds
				: Object.keys(this.runningServers);
		return candidates.filter((botId) => {
			const bot = this.runningServers[botId];
			const members = bot && bot.teamInfo && bot.teamInfo.members;
			if (!members) return false; // down, or no team poll landed yet
			return members.some((m) => String(m.steamId) === wanted);
		});
	}

	// Live-dashboard reads (web "live map" page) — read-throughs of in-memory
	// state, same zero-Rust+-traffic contract as getTeamSnapshot above. The
	// read also KICKS the bot's lazy caches (game time, device scan) — that's
	// the mechanism that scopes their Rust+ cost to "while somebody watches".
	getDashboardSnapshot(botId) {
		const bot = this.runningServers[botId];
		if (!bot) return null;
		try {
			bot.maybeRefreshDashboardState();
		} catch (err) {
			/* cache refresh must never break the read */
		}
		return buildDashboardSnapshot(bot, Date.now());
	}

	// Web dashboard switch toggle (silent — no team-chat announcement).
	// Running but no live socket -> "not_connected" (the route answers 409).
	isBotConnected(botId) {
		const bot = this.runningServers[botId];
		if (!bot) return null;
		return this.botSocketUp(bot);
	}

	async setDeviceValueFromWeb(botId, deviceId, value) {
		const bot = this.runningServers[botId];
		if (!bot) return false;
		return bot.setDeviceValueFromWeb(deviceId, value);
	}

	async setGroupValueFromWeb(botId, groupName, value) {
		const bot = this.runningServers[botId];
		if (!bot) return false;
		return bot.setGroupValueFromWeb(groupName, value);
	}

	// Map-group actions (dashboard). All answer null when the bot isn't
	// running — group state lives on the bot instance, so there's nothing to
	// mutate without it. BM lookups inside stay on the bm-gateway path.
	addTrackedGroup(botId, x, y) {
		const bot = this.runningServers[botId];
		if (!bot || !bot.groupTracker) return null;
		return bot.groupTracker.addGroup(x, y);
	}

	deleteTrackedGroup(botId, name) {
		const bot = this.runningServers[botId];
		if (!bot || !bot.groupTracker) return null;
		return { success: bot.groupTracker.deleteGroup(name) };
	}

	async addTrackedGroupMember(botId, name, query) {
		const bot = this.runningServers[botId];
		if (!bot || !bot.groupTracker) return null;
		return bot.groupTracker.addMember(name, query);
	}

	removeTrackedGroupMember(botId, name, bmId) {
		const bot = this.runningServers[botId];
		if (!bot || !bot.groupTracker) return null;
		return { success: bot.groupTracker.removeMember(name, bmId) };
	}

	// Flat !track list remove (tracked panel X) — silent, unlike !untrack.
	untrackPlayer(botId, bmId) {
		const bot = this.runningServers[botId];
		if (!bot || !bot.playerTracker) return null;
		return { success: bot.playerTracker.untrackById(bmId) };
	}

	// Web dashboard chat: a "!command" dispatches exactly like Discord input,
	// anything else relays into team chat as "<user>: <text>". Both leave a
	// transcript row (kind "web") like the Discord paths do.
	webChat(botId, sender, message) {
		const bot = this.runningServers[botId];
		if (!bot) return false;
		const text = String(message || "").trim();
		if (!text) return false;
		// No live socket (relay_paused, relink_needed, parked, mid-redial): the
		// route answers 409 instead of a handler throwing on a dead socket.
		if (!this.botSocketUp(bot) || !bot.RustCommandHandler) return "not_connected";
		this.logChat(botId, { kind: "web", sender, steamId: null, message: text });
		if (text.startsWith("!")) {
			const run = () => bot.RustCommandHandler.dispatch(text, sender);
			if (typeof bot.guard === "function") bot.guard("web command", run);
			else run();
		} else {
			bot.relayChatToGame(sender, text);
		}
		return true;
	}

	// The feed key a bot's server uses (same construction as RustPlusBot and
	// releaseMapFeed). A hibernating bot has no `feed` of its own, but the
	// server's feed may still exist for another bot — and its retained geometry
	// is what mapMeta reads.
	feedKeyOf(bot) {
		return serverKeyOf(bot);
	}

	// Why can't this bot serve its map right now? Every failure in the live-map
	// path used to surface as the same opaque 404 — "map not available yet" —
	// whether the bot was missing, the game server had answered nothing, the
	// socket was down, the fetch was cooling down, or BattleMetrics had no map
	// for the server. That made "the map isn't loading" undiagnosable without
	// shell access. This is the one place that names them.
	//
	// `blocking` marks states that will NOT clear on their own within a retry or
	// two, so a route can log those and stay quiet about the ordinary warm-up.
	describeMapReadiness(botId) {
		const bot = this.runningServers[botId];
		if (!bot) return { blocking: true, detail: "bot is not running" };
		const connected = !!(
			bot.rustplus &&
			bot.rustplus.websocket &&
			bot.rustplus.isConnected()
		);
		if (!connected) return { blocking: true, detail: "rust+ socket is not connected" };
		// Checked before the serverInfo test below, because it is the REASON that
		// test fails on a rejected pairing — and the old wording ("has not answered
		// getInfo") actively misled: the server answers instantly, with a refusal.
		if (bot.pairingBroken) {
			return {
				blocking: true,
				detail:
					`the game server rejected this bot's rust+ pairing (getInfo -> ${bot.pairing.error}) - ` +
					"the pairing must be re-made in the Rust+ mobile app",
			};
		}
		const info = bot.serverInfo || null;
		if (!info || !info.mapSize || !info.wipeTime) {
			return {
				blocking: true,
				detail:
					"the game server has not answered getInfo (no map size yet) - " +
					"rate limiting, or a restart stampede; the pairing itself is accepted",
			};
		}
		const feed = bot.feed || this.mapFeeds[this.feedKeyOf(bot)] || null;
		if (feed && Date.now() < feed.mapImageCooldownUntil) {
			const secs = Math.ceil((feed.mapImageCooldownUntil - Date.now()) / 1000);
			return { blocking: false, detail: `map fetch is cooling down (${secs}s left)` };
		}
		if (feed && feed.mapImageFetch) {
			return { blocking: false, detail: "map fetch in flight" };
		}
		if (bot.hibernating) {
			return { blocking: false, detail: "bot is hibernating; fetching on demand" };
		}
		return { blocking: false, detail: "map not fetched yet" };
	}

	getMapMeta(botId) {
		const bot = this.runningServers[botId];
		if (!bot) return null;
		const feed = bot.feed || this.mapFeeds[this.feedKeyOf(bot)];
		return mapMetaOf(feed, bot.serverInfo);
	}

	// Wipe fingerprint for the map image's ETag — answerable without the image
	// itself, so a browser's If-None-Match revalidation costs zero Rust+ calls.
	// null while serverInfo hasn't landed (rate-limited connect).
	getMapVersion(botId) {
		const bot = this.runningServers[botId];
		if (!bot) return null;
		return mapVersionOf(bot.serverInfo);
	}

	// Map JPEG fetched on demand from the game server (the feed retains only
	// the small geometry fields — see MapFeed.retainMapGeometry). Resolves
	// null while the bot/feed is down, the fetch times out, or a cold fetch is
	// cooling down. The wipe fingerprint goes in as the cache key, so viewers
	// after the first are answered without touching the game server at all.
	// A HIBERNATING bot has no feed subscription, but its socket is live and the
	// dashboard is asking — so borrow (or lazily create) the server's feed and
	// hand it this bot as the delegate. Creating a feed does NOT start the 1.5s
	// poll (that begins on subscribe), so this never wakes a sleeping server; it
	// just gives the on-demand fetch its cache/cooldown/timeout, and parks the
	// retained geometry where getMapMeta will find it.
	fetchMapImage(botId) {
		const bot = this.runningServers[botId];
		if (!bot) return Promise.resolve(null);
		const feed = bot.feed || this.getMapFeed(this.feedKeyOf(bot));
		return feed.fetchMapImage(mapVersionOf(bot.serverInfo), bot);
	}

	// The rustmaps.com page for this server's current map, for the dashboard's
	// link-out button. Costs nothing at rustmaps.com: the mapid is read out of
	// BattleMetrics' own payload and cached per wipe. Null = BM has no listing
	// for this server, or its listing describes a different world.
	getRustmapsUrl(botId) {
		const bot = this.runningServers[botId];
		if (!bot) return Promise.resolve(null);
		const wipeVersion = mapVersionOf(bot.serverInfo);
		if (!wipeVersion) return Promise.resolve(null);
		const info = bot.serverInfo || {};
		return this.rustmapsLinks.getMapUrl({
			wipeVersion,
			// Our own world, from getInfo. The BM listing must describe THIS map
			// or no link is served — the tracker resolves BM servers by IP, and
			// one IP can host several Rust worlds (see rustmapsLink.js).
			expected: { seed: info.seed, size: info.mapSize },
			fetchServerDetail: async () => {
				const tracker = bot.playerTracker;
				if (!tracker) return null;
				if (!tracker.bmServerId) await tracker.resolveServer();
				if (!tracker.bmServerId) return null;
				return tracker.bmGet(`/v1/servers/${tracker.bmServerId}`);
			},
		});
	}

	getBotByChannel(channelId) {
		return (
			Object.values(this.runningServers).find(
				(bot) => bot && bot.discordChannel === channelId,
			) || null
		);
	}

	// Relay a plain (non-command) Discord message into the team chat of the bot
	// bound to that channel. No-op if the channel isn't bound to a running bot.
	// Posting rights in a bound channel are the ONLY gate on this path, and one
	// relayed line costs up to 6 tokens against the game server's per-player
	// bucket: splitForChat yields up to 3 chunks and each sendTeamMessage is 2.
	// Discord's own ceiling of ~5 messages per 5s is therefore ~30 tokens per 5s
	// against a 15-token refill, so one channel member could empty a bucket the
	// bot's 1.5s team poll already idles at a third of. Worse, that bucket is
	// SHARED with every other tenant's bot on the game server, so their death
	// detection and map loads degrade for people who are not even in that
	// Discord. Each relayed line also writes a chat_logs row.
	//
	// The identical-text suppression in _sendRaw is not a defence: it only
	// catches a repeat of the SAME line inside 5 seconds.
	static DISCORD_BUDGET = { capacity: 8, refillPerMinute: 30 };
	// Long enough for any real message; splitForChat truncates to 3 chunks
	// anyway, so past this the only thing growing is the transcript row.
	static MAX_RELAY_CHARS = 400;
	static DISCORD_THROTTLE_NOTICE_MS = 30_000;

	/**
	 * Spend one unit of a bound channel's traffic budget. Returns false when the
	 * channel has run out, and says so in Discord at most once per 30s — the
	 * notice goes to DISCORD, not in-game, because in-game is the thing being
	 * protected and a chat send there costs 2 more tokens.
	 */
	allowDiscordTraffic(channelId) {
		let bucket = this.discordBudgets[channelId];
		if (!bucket) {
			bucket = new TokenBucket({ ...BotManager.DISCORD_BUDGET });
			this.discordBudgets[channelId] = bucket;
		}
		if (bucket.take()) return true;

		const now = Date.now();
		const lastNotice = this.discordThrottleNoticeAt[channelId] || 0;
		if (now - lastNotice >= BotManager.DISCORD_THROTTLE_NOTICE_MS) {
			this.discordThrottleNoticeAt[channelId] = now;
			log.warn(`discord channel ${channelId} is over its relay budget - dropping traffic`);
			this.sendMessageToBoundChannels(
				channelId,
				"Slow down - too many messages for the game server to accept. Some were not relayed.",
			);
		}
		return false;
	}

	relayDiscordChat(channelId, discordUser, text) {
		const bot = this.getBotByChannel(channelId);
		if (!bot) return;
		if (!this.botSocketUp(bot)) {
			this.noteNotConnected(channelId);
			return "not_connected";
		}
		if (!this.allowDiscordTraffic(channelId)) return;
		const line = String(text == null ? "" : text).slice(0, BotManager.MAX_RELAY_CHARS);
		this.logChat(bot.botId, {
			kind: "discord",
			sender: discordUser,
			steamId: null,
			message: line,
		});
		bot.relayChatToGame(discordUser, line);
	}

	// Run a !command typed in a bound Discord channel against that channel's bot.
	// Responses go to in-game team chat and mirror back to Discord.
	handleDiscordCommand(channelId, commandMessage, sender) {
		const bot = this.getBotByChannel(channelId);
		if (!bot) return; // channel isn't bound to a running bot
		if (!this.botSocketUp(bot) || !bot.RustCommandHandler) {
			this.noteNotConnected(channelId);
			return "not_connected";
		}
		// Same budget as the relay: !pop and !time each issue a fresh getInfo /
		// getTime before any dedup applies, so command spam is the same shape of
		// drain as chat spam.
		if (!this.allowDiscordTraffic(channelId)) return;
		this.logChat(bot.botId, {
			kind: "discord",
			sender,
			steamId: null,
			message: commandMessage,
		});
		const run = () => bot.RustCommandHandler.dispatch(commandMessage, sender);
		if (typeof bot.guard === "function") bot.guard("discord command", run);
		else run();
	}

	// Resolve which running bot an FCM event (alarm / entity pairing) belongs to,
	// by the game server's ip(+port) + the user whose listener caught it. The
	// backend resolves in order: the user's own/shared RUNNING bot, then any
	// RUNNING bot whose live team contains the user's Steam account (a
	// teammate's pairing/alarm belongs to the team's bot even unshared), then a
	// stopped accessible bot. Logs instead of crashing when the bot isn't
	// running — before this, an alarm for a stopped bot threw on
	// `undefined.sendTeamMessage` inside an uncaught promise.
	//
	// The two ways this drops an event used to share one message, which made them
	// indistinguishable in hindsight: "no bot of user X matches" is a DATA problem
	// (no owned/shared/same-team bot holds this ip:port), while "bot isn't
	// running" is a STATE problem the owner fixes by starting it. Both are
	// silent in team chat, so the log is the only place they can be told apart.
	botForFCMEvent(kind, bodyJson, userId) {
		return this.rest
			.getBotIdbyServerIpAndUserId(bodyJson, userId)
			.then((botId) => {
				if (!botId) {
					log.warn(
						`${kind} DROPPED: no bot of user ${userId} matches ${pushWhere(bodyJson)} ` +
							`(missing bot doc, or the doc holds a different relay id / ip:port)`,
					);
					return null;
				}
				const bot = this.runningServers[botId];
				if (!bot) {
					log.warn(
						`${kind} DROPPED: bot ${botId} (${pushWhere(bodyJson)}, user ${userId}) is not running - ` +
							`start it to receive pairings and alarms`,
					);
					return null;
				}
				log.info(
					`${kind} routed to bot ${botId} (${pushWhere(bodyJson)}, user ${userId})`,
				);
				return bot;
			})
			.catch((err) => {
				log.warn(
					`${kind} DROPPED: routing lookup failed for ${pushWhere(bodyJson)}, user ${userId}:`,
					err.message,
				);
				return null;
			});
	}

	// Smart-alarm push -> team chat. Title + message are the texts set on the alarm
	// in-game, so include both ("Raid Alert: <title>: <message>").
	sendAlarm(title, message, bodyJson, userId) {
		this.botForFCMEvent("alarm", bodyJson, userId).then((bot) => {
			if (!bot) return;
			const text = [title, message].filter(Boolean).join(": ");
			bot.sendTeamMessage("Raid Alert: " + (text || "alarm triggered"));
		});
	}

	// Any smart-entity pairing (switch, alarm, storage monitor) -> confirm in the
	// team chat of the right bot. Alarms/monitors used to get NO feedback at all.
	// stale = a replayed push from before a restart (FCMListener only forwards
	// stale ALARM pairings, for their silent registration).
	handleEntityPairing(bodyJson, userId, stale) {
		this.botForFCMEvent("entity pairing", bodyJson, userId).then((bot) => {
			if (!bot) return;
			bot.onEntityPaired(bodyJson, { stale: !!stale });
		});
	}
}

module.exports = BotManager;
