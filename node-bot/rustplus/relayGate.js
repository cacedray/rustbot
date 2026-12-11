// The relay gate: the dead switch between this process and Facepunch's
// Rust+ relay (docs/rustplus-relay.md section 4), plus the two stack-wide
// relay budgets that live beside it (section 3, guard rails 2 and 5).
//
// Pure, with an injectable clock. BotManager owns the one instance and does
// the side effects (closing sockets, persisting the trip to the backend);
// this file only decides.
//
// Why a dead switch at all: every relay socket and every token refresh is
// keyed to a real user's Steam account and arrives at Facepunch from ONE
// host IP. A bug that hammers the relay (or a relay-side change that makes
// every dial fail) looks, from Facepunch's side, like abuse from that IP and
// those accounts. The gate stops all traffic to companion-rust.facepunch.com
// the moment the pattern stops looking like one user's bad token, and only a
// human re-arms it.
//
// Trip rules, inside a sliding window (RELAY_GATE_WINDOW_MS, 15 min):
//   - HTTP 429 from 2 or more distinct bots (any accounts), or
//   - gate-counting refusals (401, 403 with a token we believed valid, any
//     other unexpected 4xx) from 3 or more distinct bots spanning 2 or more
//     distinct Steam accounts.
// Refresh calls count as pseudo-bot `refresh:<steamId>`. One account's
// expired or revoked token (at most 2 bots) never trips it alone.

const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_MAX_DIALS_PER_MIN = 12;
const DEFAULT_MAX_SOCKETS_PER_ACCOUNT = 2;
// The camera page's live session (docs/camera.md 4.3) is its own relay socket
// on the bot owner's account, held BESIDE the bots' cap rather than inside it,
// so watching a camera never knocks a bot offline: at most 2 bot sockets + 1
// camera socket per account. 5 parallel sockets on one account measured fine
// (docs/rustplus-relay.md section 10).
const DEFAULT_MAX_CAMERA_SOCKETS_PER_ACCOUNT = 1;
// push/register is the one Facepunch call that is not a socket. Two pools,
// independent and stack-wide, per rolling hour: the link flow (user-driven,
// so junk-able) and the weekly refresh. Separate so a flood of junk link
// attempts can never starve the refresh that keeps every account's token alive.
// RELAY_MAX_PUSH_REGISTER_PER_HOUR, when set, is the per-POOL value.
const DEFAULT_MAX_PUSH_REGISTER_PER_HOUR = 20;
const PUSH_REGISTER_POOLS = ["link", "refresh"];
const DIAL_WINDOW_MS = 60 * 1000;
const PUSH_REGISTER_WINDOW_MS = 60 * 60 * 1000;

const TRIP_429_BOTS = 2;
const TRIP_REFUSAL_BOTS = 3;
const TRIP_REFUSAL_ACCOUNTS = 2;

function positiveInt(value, fallback) {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

// Settings from the environment, with the contract's defaults.
function gateSettingsFromEnv(env = process.env) {
	return {
		windowMs: positiveInt(env.RELAY_GATE_WINDOW_MS, DEFAULT_WINDOW_MS),
		maxDialsPerMin: positiveInt(env.RELAY_MAX_DIALS_PER_MIN, DEFAULT_MAX_DIALS_PER_MIN),
		maxSocketsPerAccount: positiveInt(
			env.RELAY_MAX_SOCKETS_PER_ACCOUNT,
			DEFAULT_MAX_SOCKETS_PER_ACCOUNT,
		),
		maxPushRegisterPerHour: positiveInt(
			env.RELAY_MAX_PUSH_REGISTER_PER_HOUR,
			DEFAULT_MAX_PUSH_REGISTER_PER_HOUR,
		),
		maxCameraSocketsPerAccount: positiveInt(
			env.RELAY_MAX_CAMERA_SOCKETS_PER_ACCOUNT,
			DEFAULT_MAX_CAMERA_SOCKETS_PER_ACCOUNT,
		),
	};
}

/**
 * Does this event list trip the gate? Returns {rule, reason} or null.
 * Events: {at, botId, steamId, kind: "429"|"refusal", status}. Only events
 * inside the window count.
 */
function evaluateTrip(events, windowMs, now) {
	const recent = (events || []).filter((e) => e && now - e.at <= windowMs);
	const mins = Math.round(windowMs / 60000);

	const bots429 = new Set(recent.filter((e) => e.kind === "429").map((e) => e.botId));
	if (bots429.size >= TRIP_429_BOTS) {
		return {
			rule: "429",
			reason:
				`relay rate limited ${bots429.size} distinct bots within ${mins} min ` +
				`(${[...bots429].join(", ")})`,
		};
	}

	const refusals = recent.filter((e) => e.kind === "refusal");
	const bots = new Set(refusals.map((e) => e.botId));
	const accounts = new Set(refusals.map((e) => e.steamId).filter(Boolean));
	if (bots.size >= TRIP_REFUSAL_BOTS && accounts.size >= TRIP_REFUSAL_ACCOUNTS) {
		const statuses = [...new Set(refusals.map((e) => e.status || "?"))].join("/");
		return {
			rule: "refusal",
			reason:
				`relay refused ${bots.size} distinct bots across ${accounts.size} Steam ` +
				`accounts within ${mins} min (HTTP ${statuses})`,
		};
	}
	return null;
}

class RelayGate {
	constructor({
		now = Date.now,
		windowMs = DEFAULT_WINDOW_MS,
		maxDialsPerMin = DEFAULT_MAX_DIALS_PER_MIN,
		maxSocketsPerAccount = DEFAULT_MAX_SOCKETS_PER_ACCOUNT,
		maxPushRegisterPerHour = DEFAULT_MAX_PUSH_REGISTER_PER_HOUR,
		maxCameraSocketsPerAccount = DEFAULT_MAX_CAMERA_SOCKETS_PER_ACCOUNT,
	} = {}) {
		this.now = now;
		this.windowMs = windowMs;
		this.maxDialsPerMin = maxDialsPerMin;
		this.maxSocketsPerAccount = maxSocketsPerAccount;
		this.maxPushRegisterPerHour = maxPushRegisterPerHour;
		this.maxCameraSocketsPerAccount = maxCameraSocketsPerAccount;
		// pool -> push/register call timestamps inside the last hour.
		this.pushRegisters = Object.fromEntries(PUSH_REGISTER_POOLS.map((p) => [p, []]));
		// The gate starts CLOSED: until the persisted state has been read from
		// the backend we do not know whether an operator left it tripped, and
		// "unknown" must not mean "go".
		this.loaded = false;
		this.tripped = false;
		this.reason = null;
		this.since = null;
		// Gate-counting events inside the window, oldest first.
		this.events = [];
		// The events that tripped it (what gets persisted and shown).
		this.tripEvents = [];
		// Relay dial timestamps inside the last minute.
		this.dials = [];
		// botId -> steamId: which bots hold one of their account's relay
		// socket slots. Sticky while the bot runs (released on stop), so a
		// third bot cannot take a slot just because the first is mid-backoff.
		this.sockets = new Map();
		// The holders in `sockets` that were claimed with an `extra` allowance
		// (camera sessions). Counted only against that allowance, never
		// against the bots' cap, and the bots' claims never count them.
		this.extraSockets = new Set();
	}

	isOpen() {
		return this.loaded && !this.tripped;
	}

	// The same, for the per-bot connection state, which reaches EVERY user
	// (/bots/connections, the dashboard snapshot): fixed strings only. The trip
	// reason names other users' bot ids, Steam ids and admin names; it stays in
	// the admin views (/relay/gate, /stats).
	userDetail() {
		if (!this.loaded) return "relay gate state not read from the backend yet";
		if (this.tripped) return "relay gate tripped";
		return null;
	}

	// Why relay traffic is not allowed right now (operator English), or null.
	// ADMIN ONLY: carries the trip reason.
	closedDetail() {
		if (!this.loaded) {
			return "relay gate state not read from the backend yet - holding all relay traffic";
		}
		if (this.tripped) {
			return `relay gate tripped (${this.reason || "no reason given"}) - no relay traffic until an operator re-arms it`;
		}
		return null;
	}

	_prune(now) {
		this.events = this.events.filter((e) => now - e.at <= this.windowMs);
		this.dials = this.dials.filter((t) => now - t < DIAL_WINDOW_MS);
		for (const pool of PUSH_REGISTER_POOLS) {
			this.pushRegisters[pool] = this.pushRegisters[pool].filter(
				(t) => now - t < PUSH_REGISTER_WINDOW_MS,
			);
		}
	}

	_trip(reason, now, events) {
		this.tripped = true;
		this.reason = reason;
		this.since = now;
		this.tripEvents = (events || this.events).slice();
	}

	/**
	 * Count one gate event. kind "429" or "refusal". Returns
	 * {tripped, justTripped, reason}. A gate that is already tripped stays
	 * tripped; nothing here ever re-arms.
	 */
	record({ botId, steamId, kind, status }) {
		const now = this.now();
		this._prune(now);
		if (kind !== "429" && kind !== "refusal") {
			return { tripped: this.tripped, justTripped: false, reason: this.reason };
		}
		this.events.push({
			at: now,
			botId: String(botId),
			steamId: steamId ? String(steamId) : null,
			kind,
			status: status == null ? null : Number(status),
		});
		if (this.tripped) {
			return { tripped: true, justTripped: false, reason: this.reason };
		}
		const verdict = evaluateTrip(this.events, this.windowMs, now);
		if (!verdict) return { tripped: false, justTripped: false, reason: null };
		this._trip(verdict.reason, now);
		return { tripped: true, justTripped: true, reason: verdict.reason };
	}

	// POST /relay/trip. Returns true when THIS call tripped it.
	trip(reason) {
		if (this.tripped) return false;
		const now = this.now();
		this._prune(now);
		this._trip(`manual: ${reason || "no reason given"}`, now);
		// A manual trip is also an answer to "what is the gate's state", so a
		// gate that had not been read yet is now known: tripped.
		this.loaded = true;
		return true;
	}

	// POST /relay/rearm (after the backend cleared its copy). The only way back.
	// Returns false (and changes nothing) on a gate that is already open.
	rearm() {
		if (this.isOpen()) return false;
		this.loaded = true;
		this.tripped = false;
		this.reason = null;
		this.since = null;
		this.events = [];
		this.tripEvents = [];
		return true;
	}

	// The persisted state from GET /system/relayGate. A tripped state is
	// adopted as-is (it is already persisted, nothing to re-send).
	load(state) {
		this.loaded = true;
		if (state && state.tripped) {
			this.tripped = true;
			this.reason = state.reason || "tripped before this process started";
			this.since = Number(state.since) || this.now();
			this.tripEvents = Array.isArray(state.events) ? state.events.slice() : [];
		} else if (!this.tripped) {
			this.reason = null;
			this.since = null;
		}
		return this.tripped;
	}

	// The stack-wide dial budget. `consume: false` only asks; a dial over the
	// budget waits for the next connection-checker tick.
	tryDial({ consume = true } = {}) {
		const now = this.now();
		this._prune(now);
		if (this.dials.length >= this.maxDialsPerMin) return false;
		if (consume) this.dials.push(now);
		return true;
	}

	// The stack-wide push/register budget of one pool ("link" or "refresh").
	// `consume: false` only asks. Over budget the caller answers 429
	// {error:"budget"} without calling Facepunch (and without a gate count:
	// nothing reached Facepunch). An unknown pool is always refused.
	tryPushRegister(pool, { consume = true } = {}) {
		const list = this.pushRegisters[pool];
		if (!list) return false;
		const now = this.now();
		this._prune(now);
		if (this.pushRegisters[pool].length >= this.maxPushRegisterPerHour) return false;
		if (consume) this.pushRegisters[pool].push(now);
		return true;
	}

	// Slots the account holds in one pool: the bots' (extra false) or the
	// allowance beyond it (extra true).
	socketsFor(steamId, { extra = false } = {}) {
		const want = String(steamId);
		let n = 0;
		for (const [id, s] of this.sockets) {
			if (s === want && this.extraSockets.has(id) === !!extra) n += 1;
		}
		return n;
	}

	holdsSocket(botId) {
		return this.sockets.has(String(botId));
	}

	// Would this bot be refused a slot right now? `extra` (a count, e.g.
	// maxCameraSocketsPerAccount) asks about the allowance beyond the bots'
	// cap instead of the cap itself.
	accountBusy(botId, steamId, { extra = 0 } = {}) {
		const id = String(botId);
		if (this.sockets.get(id) === String(steamId) && this.extraSockets.has(id) === extra > 0) {
			return false;
		}
		return extra > 0
			? this.socketsFor(steamId, { extra: true }) >= extra
			: this.socketsFor(steamId) >= this.maxSocketsPerAccount;
	}

	// Take (or keep) one of the account's relay socket slots. Idempotent.
	// With `extra` > 0 the slot comes from an allowance of that size held
	// beside the bots' cap (the camera session, key `camera:<botId>`).
	claimSocket(botId, steamId, { extra = 0 } = {}) {
		const id = String(botId);
		const acct = String(steamId);
		const wantExtra = extra > 0;
		if (this.sockets.get(id) === acct && this.extraSockets.has(id) === wantExtra) return true;
		// a holder whose account (or pool) changed re-claims fresh
		this.sockets.delete(id);
		this.extraSockets.delete(id);
		const full = wantExtra
			? this.socketsFor(acct, { extra: true }) >= extra
			: this.socketsFor(acct) >= this.maxSocketsPerAccount;
		if (full) return false;
		this.sockets.set(id, acct);
		if (wantExtra) this.extraSockets.add(id);
		return true;
	}

	releaseSocket(botId) {
		this.sockets.delete(String(botId));
		this.extraSockets.delete(String(botId));
	}

	// GET /relay/gate and /stats `relayGate`.
	snapshot() {
		const now = this.now();
		this._prune(now);
		const perAccount = {};
		for (const [botId, steamId] of this.sockets) {
			(perAccount[steamId] ??= []).push(botId);
		}
		return {
			open: this.isOpen(),
			loaded: this.loaded,
			tripped: this.tripped,
			reason: this.reason,
			since: this.since,
			events: this.tripped ? this.tripEvents.slice() : this.events.slice(),
			windowMs: this.windowMs,
			dials: { lastMinute: this.dials.length, maxPerMin: this.maxDialsPerMin },
			pushRegister: Object.fromEntries(
				PUSH_REGISTER_POOLS.map((pool) => [
					pool,
					{ lastHour: this.pushRegisters[pool].length, maxPerHour: this.maxPushRegisterPerHour },
				]),
			),
			sockets: {
				maxPerAccount: this.maxSocketsPerAccount,
				maxCameraPerAccount: this.maxCameraSocketsPerAccount,
				perAccount,
			},
		};
	}
}

module.exports = {
	RelayGate,
	evaluateTrip,
	gateSettingsFromEnv,
	DEFAULT_WINDOW_MS,
	DEFAULT_MAX_DIALS_PER_MIN,
	DEFAULT_MAX_SOCKETS_PER_ACCOUNT,
	DEFAULT_MAX_CAMERA_SOCKETS_PER_ACCOUNT,
	DEFAULT_MAX_PUSH_REGISTER_PER_HOUR,
	PUSH_REGISTER_POOLS,
};
