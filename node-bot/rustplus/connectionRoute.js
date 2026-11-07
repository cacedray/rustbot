// Which way a bot reaches its game server, whether it may dial right now, what
// a failed dial means, and the one connection state the rest of the stack
// reads (docs/rustplus-relay.md sections 2-5).
//
// Mixed into RustPlusBot.prototype by property descriptor, like the other
// mixins. The decisions are pure and live elsewhere: relayRoute.js (URL,
// subprotocols, token claims, failure table), relayGate.js (dead switch and
// budgets), connState.js (state derivation). What is here is the glue that
// reads this bot's facts and applies the answers to it.
//
// Two routes:
//   relay   the bot has a relay `serverId` (the GUID the pairing push carries
//           as `id`): wss://companion-rust.facepunch.com/socket/{serverId},
//           authenticated by the ACCOUNT token in the subprotocol
//   direct  legacy bots with only ip/port, until they are re-paired; works
//           only against servers that have not taken the 2026-11-06 hotfix
// A bot with neither never dials (repair_needed).

const {
	relayUrl,
	authSubprotocols,
	tokenUsable,
	tokenRemainingMs,
	decodeAuthToken,
	classifyRelayFailure,
	classifyDirectFailure,
} = require("./relayRoute.js");
const {
	deriveConnState,
	stepConnState,
	bmServerStatus,
	CONNECT_GRACE_MS,
	DIRECT_HANGUP_REPAIR_STREAK,
} = require("./connState.js");
const {
	reconnectDelay,
	relayReconnectDelay,
	DIRECT_REPAIR_REDIAL_MS,
} = require("./reconnectPolicy.js");
const { describePairing } = require("./pairingState.js");

// At most one BattleMetrics status read per bot per 5 minutes.
const SERVER_STATUS_EVERY_MS = 5 * 60 * 1000;
// A bot whose server BM could not find does not re-search on every status
// check: the search is 1-2 gateway calls, and "not listed" rarely changes.
const BM_RESOLVE_RETRY_MS = 30 * 60 * 1000;

const UNKNOWN_STATUS = Object.freeze({ serverStatus: "unknown", bmStatus: null });

module.exports = {
	routeOf() {
		if (this.serverId) return "relay";
		if (this.server && this.port) return "direct";
		return "none";
	},

	// What the logs call the far end. Never contains a token.
	endpointLabel() {
		const route = this.routeOf();
		if (route === "relay") return `relay ${this.serverId}`;
		if (route === "direct") return `${this.server}:${this.port}`;
		return "no address";
	},

	relayGateRef() {
		const bm = this.botManager;
		return bm && bm.relayGate ? bm.relayGate : null;
	},

	// Account-wide refusal marks, keyed (steamId, iss): a refused token is
	// refused for every bot (rustplus/authTokens.js).
	tokenRefusals() {
		const bm = this.botManager;
		return bm && bm.tokenRefusals ? bm.tokenRefusals : null;
	},

	/**
	 * Give THIS bot its account token, or take it away (null). Tokens are per
	 * bot: the backend decides which token each bot may use (its owner's own)
	 * and delivers it on /bots/start or POST /user/authToken {token, botIds}.
	 * A token that does not decode, or names another Steam account than this
	 * bot's pairing, is never held: `onUnusable: "clear"` (the /bots/start
	 * meaning, "this is the token") leaves the bot with none, "keep" leaves the
	 * current one. A change wakes a relink_needed bot unless `wake: false`.
	 * Returns {applied, changed, reason?}. Never logs the token.
	 */
	setAuthToken(token, { wake = true, onUnusable = "keep" } = {}) {
		let next = typeof token === "string" && token ? token : null;
		if (next) {
			const claims = decodeAuthToken(next);
			const reason = !claims
				? "unreadable"
				: claims.steamId !== String(this.playerId)
					? "steam_mismatch"
					: null;
			if (reason) {
				if (this.log) {
					this.log.warn(
						reason === "unreadable"
							? "auth token ignored: it does not decode"
							: `auth token ignored: it belongs to Steam account ${claims.steamId}, not this bot's ${this.playerId}`,
					);
				}
				if (onUnusable !== "clear") return { applied: false, changed: false, reason };
				next = null;
			}
		}
		const changed = next !== (this.authToken || null);
		this.authToken = next;
		if (changed && wake) this.onAuthTokenChanged();
		return { applied: true, changed };
	},

	// Claims of this bot's token (decoded once per token string), or null.
	authTokenClaims() {
		const token = this.authToken || null;
		if (!token) return null;
		if (this._authClaimsFor !== token) {
			this._authClaimsFor = token;
			this._authClaims = decodeAuthToken(token);
		}
		return this._authClaims;
	},

	// The relay token fact for THIS bot:
	// {state: "ok", token} | {state: "missing"|"expiring"|"rejected", status?, detail}
	relayTokenFact(now = Date.now()) {
		const token = this.authToken || null;
		if (!token) {
			return {
				state: "missing",
				detail: "no Rust+ link token for this bot - link Rust+ again",
			};
		}
		const entry = this.authTokenClaims();
		if (!entry || entry.steamId !== String(this.playerId)) {
			return {
				state: "missing",
				detail: "this bot's Rust+ link token does not belong to its Steam account - link Rust+ again",
			};
		}
		const refusals = this.tokenRefusals();
		const refused = refusals ? refusals.get(token) : null;
		if (refused) {
			const status = refused.status;
			return {
				state: "rejected",
				status,
				detail:
					status === 401
						? "relay refused the auth subprotocol (HTTP 401)"
						: `relay refused the account token (HTTP ${status || 403}) - link Rust+ again`,
			};
		}
		const remaining = tokenRemainingMs(entry, now);
		if (remaining <= 0) {
			return {
				state: "expiring",
				detail: `account token expired ${new Date(entry.exp * 1000).toISOString()} - link Rust+ again`,
			};
		}
		if (!tokenUsable(entry, now)) {
			return {
				state: "expiring",
				detail:
					`account token expires in ${Math.max(1, Math.round(remaining / 60000))} min ` +
					"(under the 10 min floor) - not dialling with it",
			};
		}
		return { state: "ok", token };
	},

	/**
	 * May this bot dial right now? {ok: true, route, token?} or
	 * {ok: false, route, reason}. The checks run in the contract's order and
	 * stop at the first no, so nothing is spent on a dial that cannot happen:
	 * gate, then token, then the account's socket slot (sticky, idempotent),
	 * then the stack-wide dial budget. `consume: false` asks the budget
	 * without spending it (keepConAlive peeks before it tears anything down).
	 */
	planDial({ consume = true } = {}) {
		const route = this.routeOf();
		if (route === "none") return { ok: false, route, reason: "no_address" };
		if (route === "direct") return { ok: true, route };
		const gate = this.relayGateRef();
		// No gate is a wiring bug, not a reason to dial unguarded.
		if (!gate || !gate.isOpen()) return { ok: false, route, reason: "relay_paused" };
		const token = this.relayTokenFact(Date.now());
		if (token.state !== "ok") return { ok: false, route, reason: "token" };
		if (!gate.claimSocket(this.botId, this.playerId)) {
			return { ok: false, route, reason: "account_busy" };
		}
		if (!gate.tryDial({ consume })) return { ok: false, route, reason: "dial_budget" };
		return { ok: true, route, token: token.token };
	},

	// The wait before dial number `attempts + 1`, per route.
	redialDelay(attempts) {
		return this.routeOf() === "relay"
			? relayReconnectDelay(attempts)
			: reconnectDelay(attempts);
	},

	// Hook the library's socket onto the chosen route. Relay sockets never
	// take the egress pool's proxy agent: they leave from the host IP.
	applyRoute(plan) {
		const rp = this.rustplus;
		if (!rp) return;
		if (plan.route === "relay") {
			// Both fields are read by the patched library (patch-proto.js).
			rp.addressOverride = relayUrl(this.serverId);
			rp.wsProtocols = authSubprotocols(plan.token);
			this.egressId = "direct";
			return;
		}
		if (this.botManager && typeof this.botManager.egressFor === "function") {
			const egress = this.botManager.egressFor(this.botId, `${this.server}:${this.port}`);
			this.egressId = egress.id;
			if (egress.agent) {
				rp.wsOptions = { agent: egress.agent };
				this.log.info(`egress via ${egress.id}`);
			}
		}
	},

	// The library's 'error' event. A failure BEFORE the socket opened is a
	// dial failure and gets classified; an error on an open socket (a reset
	// when the game server reboots) is an ordinary drop.
	noteSocketError(err) {
		if (this.stopped) return;
		if (this.dialOpened) {
			this.noteDown((err && (err.code || err.message)) || "socket error");
			return;
		}
		this.noteDialFailure(err);
	},

	// One failed dial: classify it, apply what the table says (gate count,
	// token refusal, backoff floor), then record the outage and the state.
	noteDialFailure(err) {
		if (this.stopped) return;
		const now = Date.now();
		const route = this.routeOf();
		let failure;
		if (route === "relay") {
			failure = classifyRelayFailure(err);
			if (failure.tokenRefused) {
				// Marked by (steamId, iss), so no bot dials this token again,
				// whichever bot holds a copy of it.
				const refusals = this.tokenRefusals();
				if (refusals && this.dialToken) refusals.mark(this.dialToken, failure.status);
				// A 403 refused a token we believed valid (we never dial with one
				// expiring within 10 min). The refusal mark above is in memory
				// only, so the backend is told too, and stops handing this token
				// out on /bots/start. 401 is our bug, not the token's: not reported.
				if (
					failure.status === 403 &&
					this.dialToken &&
					this.botManager &&
					typeof this.botManager.reportAuthTokenRejected === "function"
				) {
					const claims = decodeAuthToken(this.dialToken);
					// No iss = no way for the backend to tell this token from the
					// account's next one; such a report is never sent.
					if (claims && claims.iss != null) {
						this.botManager.reportAuthTokenRejected({
							steamId: claims.steamId,
							iss: claims.iss,
							status: failure.status,
						});
					}
				}
			}
			if (failure.backoffMs) {
				this.nextDialAt = Math.max(this.nextDialAt || 0, now + failure.backoffMs);
			}
			if (
				failure.gate &&
				this.botManager &&
				typeof this.botManager.noteRelayFailure === "function"
			) {
				this.botManager.noteRelayFailure({
					botId: this.botId,
					steamId: this.playerId,
					kind: failure.gate,
					status: failure.status,
				});
			}
		} else {
			failure = classifyDirectFailure(err);
			this.directHangups = failure.kind === "hangup" ? (this.directHangups || 0) + 1 : 0;
			if (this.directHangups >= DIRECT_HANGUP_REPAIR_STREAK) {
				this.nextDialAt = Math.max(this.nextDialAt || 0, now + DIRECT_REPAIR_REDIAL_MS);
			}
		}
		const prevKind = this.lastFailure ? this.lastFailure.kind : null;
		this.lastFailure = { ...failure, at: now };
		// Inside one outage the first reason used to be the only one ever
		// logged. A change of reason is a transition worth a line; the same
		// reason again is an attempt and is not.
		if (prevKind && prevKind !== failure.kind && this.downSince != null) {
			this.log.warn(`dial failure changed ${prevKind} -> ${failure.kind}: ${failure.detail}`);
		}
		this.noteDown(failure.detail);
		this.refreshConnState();
	},

	// keepConAlive gave up on a handshake that never answered: ws has no
	// handshake timeout of its own, so this is the only place it surfaces.
	noteDialTimeout() {
		this.noteDialFailure({ code: "ETIMEDOUT", message: "handshake timed out" });
	},

	// The socket opened.
	noteConnected() {
		this.dialOpened = true;
		this.lastFailure = null;
		this.directHangups = 0;
		this.serverStatus = null;
		this.bmStatus = null;
		this.refreshConnState();
	},

	connFacts(now = Date.now()) {
		const route = this.routeOf();
		const rp = this.rustplus;
		const open = !!(rp && rp.websocket && rp.isConnected());
		const facts = {
			route,
			now,
			// A relay socket only counts as up once it has ANSWERED: the relay can
			// accept an upgrade and then close it or say nothing, and "open"
			// alone made that read as connected.
			connected: route === "relay" ? open && !!this.socketAnswered : open,
			pairingRejected: !!this.pairingBroken,
			pairingDetail: this.pairingBroken ? describePairing(this.pairing) : null,
			directHangups: this.directHangups || 0,
			downSince: this.downSince == null ? null : this.downSince,
			lastFailure: this.lastFailure || null,
			serverStatus: this.serverStatus || null,
			bmStatus: this.bmStatus || null,
		};
		if (route === "relay") {
			const gate = this.relayGateRef();
			facts.gateOpen = !!(gate && gate.isOpen());
			// userDetail, never closedDetail: this reaches every user, and the
			// trip reason names other users' bots and accounts.
			facts.gateDetail = gate ? gate.userDetail() : "relay gate missing";
			facts.token = this.relayTokenFact(now);
			facts.accountBusy = !!(gate && gate.accountBusy(this.botId, this.playerId));
			facts.maxSockets = gate ? gate.maxSocketsPerAccount : null;
		}
		return facts;
	},

	/**
	 * Re-derive this bot's connection state and log a TRANSITION once.
	 * Called from every event that can move it (dial, failure, open, close,
	 * gate, token, pairing latch) and from each connection-checker tick, so
	 * time-based moves (connecting -> down at 60s) land within 5s. Never
	 * throws: it runs inside socket event handlers.
	 */
	refreshConnState() {
		try {
			const now = Date.now();
			const route = this.routeOf();
			const derived = deriveConnState(this.connFacts(now));
			const prev = this.conn || null;
			const { conn, changed } = stepConnState(prev, derived, route, now);
			this.conn = conn;
			if (changed && this.log) {
				const line =
					`conn ${prev ? prev.state : "start"} -> ${conn.state} ` +
					`(route=${route} ${this.endpointLabel()}): ${conn.detail}`;
				if (conn.state === "connected" || conn.state === "connecting") {
					this.log.info(line);
				} else {
					this.log.warn(line);
				}
			}
			return conn;
		} catch (err) {
			if (this.log) {
				this.log.error(
					"connection state refresh threw (contained):",
					err && err.stack ? err.stack : err,
				);
			}
			return this.conn || null;
		}
	},

	// The contract shape, for /stats, the dashboard and GET /bots/connections.
	connSnapshot() {
		const conn = this.refreshConnState();
		return conn ? { ...conn } : null;
	},

	/**
	 * Ask BattleMetrics (through bm-gateway, via this bot's tracker) whether
	 * the game server is up, once the bot has been unable to connect for 60s
	 * with a non-auth cause. At most one read per bot per 5 minutes. "online"
	 * keeps the bot `down` (a live server we cannot reach is a real problem);
	 * anything else makes it `server_offline`.
	 */
	maybeCheckServerStatus(now = Date.now()) {
		const failure = this.lastFailure;
		if (!failure || !failure.askStatus) return false;
		if (this.downSince == null || now - this.downSince < CONNECT_GRACE_MS) return false;
		if (this.serverStatusInflight) return false;
		if (this.serverStatusCheckedAt && now - this.serverStatusCheckedAt < SERVER_STATUS_EVERY_MS) {
			return false;
		}
		this.serverStatusCheckedAt = now;
		this.serverStatusInflight = true;
		Promise.resolve()
			.then(() => this.readServerStatus())
			.then(
				(result) => result || UNKNOWN_STATUS,
				(err) => {
					if (this.log) this.log.warn("server status read failed:", err && err.message);
					return UNKNOWN_STATUS;
				},
			)
			.then((result) => {
				this.serverStatusInflight = false;
				if (this.stopped) return;
				const before = this.serverStatus;
				this.serverStatus = result.serverStatus;
				this.bmStatus = result.bmStatus;
				if (before !== result.serverStatus && this.log) {
					this.log.info(
						`server status from BattleMetrics: ${result.bmStatus || result.serverStatus}`,
					);
				}
				this.refreshConnState();
			});
		return true;
	},

	// The read itself. Resolution (ip first, then the server's name) is the
	// tracker's and cached there per bot as bmServerId; every call goes
	// through tracker.bmGet, so the bm-gateway is still the only BM egress.
	async readServerStatus() {
		const tracker = this.playerTracker;
		if (!tracker || !tracker.gatewayUrl || typeof tracker.bmGet !== "function") {
			return UNKNOWN_STATUS;
		}
		if (!tracker.bmServerId) {
			const now = Date.now();
			if (this.bmResolveAttemptAt && now - this.bmResolveAttemptAt < BM_RESOLVE_RETRY_MS) {
				return UNKNOWN_STATUS;
			}
			this.bmResolveAttemptAt = now;
			if (typeof tracker.resolveServer === "function") await tracker.resolveServer();
			if (!tracker.bmServerId) return UNKNOWN_STATUS;
		}
		const body = await tracker.bmGet(`/v1/servers/${tracker.bmServerId}`);
		return bmServerStatus(body);
	},

	// The gate tripped: close this relay socket and stay running, so a re-arm
	// resumes it. Direct bots are untouched.
	pauseForRelayGate() {
		if (this.stopped || this.routeOf() !== "relay") return;
		this.cleanupRustplusInstance();
		this.noteDown("relay gate tripped");
		this.refreshConnState();
	},

	// The gate was re-armed (or read open at boot): dial on the next tick,
	// through the dial budget, with a fresh backoff ladder. Two things survive:
	// a 429's 30-min floor (the relay asked THIS bot to wait; a re-arm is our
	// decision, not the relay's), and a token the relay refused (re-arming is
	// not a new token) unless the trip cleared its mark.
	resumeAfterRelayGate() {
		if (this.stopped || this.routeOf() !== "relay") return;
		const rateLimited = !!(this.lastFailure && this.lastFailure.kind === "http_429");
		if (!rateLimited) {
			this.nextDialAt = 0;
			this.reconnectAttempts = 0;
		}
		if (
			this.lastFailure &&
			this.lastFailure.tokenRefused &&
			this.relayTokenFact(Date.now()).state === "ok"
		) {
			this.lastFailure = null;
		}
		this.refreshConnState();
	},

	// This bot's token changed (setAuthToken). A bot parked on relink_needed
	// becomes dialable again and redials on its normal schedule.
	onAuthTokenChanged() {
		if (this.stopped || this.routeOf() !== "relay") return;
		if (this.lastFailure && this.lastFailure.tokenRefused) this.lastFailure = null;
		this.refreshConnState();
	},
};
