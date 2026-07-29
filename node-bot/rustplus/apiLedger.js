// Rust+ API call ledger: counts every rustplus.js request this bot makes and
// estimates the GAME SERVER's per-player token bucket, because the server
// enforces hard rate limits on the companion websocket and exceeding them
// drops requests and disconnects the socket (close 1006; hot reconnect loops
// have been reported to extend throttling 30-60 min).
//
// Limits (from CompanionServer.Listener via the rustplus.js README — still
// UNMEASURED by us, unlike the connection cap below):
//   per PlayerID: 25 tokens, +3/s  <- the bucket estimated here
//   per IP:       50 tokens, +15/s (shared by every bot on one game server)
// A MarkerFeed delegate bot idles at ~1.4 tokens/s of its 3/s refill (team
// poll + marker poll, both 1.5s since 2026-07-19 — at 1s each they ate 67%
// of the refill), so the estimate is the number that actually predicts
// throttling during chat/command bursts.
//
// NOT the platform ceiling, though. MEASURED 2026-07-29 on a real server
// (build 2631): a game server accepts exactly 5 concurrent Rust+ websockets
// per SOURCE IP and refuses the 6th outright — see
// RustPlusBot.MAX_CONNECTIONS_PER_IP. One bot is one socket, so connections
// run out at 5 bots per server while the per-IP token bucket is still only
// ~44% spent. Count sockets, not tokens, when asking "does another bot fit".
//
// Pure + injectable clock, mirroring bm-gateway/lib/ledger.js. Tracking only —
// nothing here throttles (that's PLAN phase 3, a separate decision).

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const PLAYER_BUCKET_CAP = 25;
const PLAYER_REFILL_PER_SEC = 3;

// Token cost per request type; anything not listed costs 1.
const TOKEN_COSTS = {
	sendTeamMessage: 2,
	getMap: 5, // full map image — why !wipe-time map refreshes are expensive
	// Camera features (unused by the bot today, kept for completeness).
	cameraInput: 0.01,
};
const DEFAULT_COST = 1;

// Keys of the sendRequest(data) object that are request PARAMETERS, not the
// request type. (seq/playerId/playerToken are added inside sendRequest and
// never appear in `data`, but skip them anyway — defensive.)
const META_KEYS = new Set(["entityId", "cameraId", "seq", "playerId", "playerToken"]);

// The one AppRequest field that names the request: {entityId, getEntityInfo:{}}
// -> "getEntityInfo". "unknown" rather than throwing on anything unexpected —
// the caller sits on the socket write path.
function classifyAppRequest(data) {
	if (!data || typeof data !== "object") return "unknown";
	for (const key of Object.keys(data)) {
		if (!META_KEYS.has(key)) return key;
	}
	return "unknown";
}

function costOf(type) {
	return TOKEN_COSTS[type] !== undefined ? TOKEN_COSTS[type] : DEFAULT_COST;
}

class ApiLedger {
	constructor({ now = Date.now } = {}) {
		this.now = now;
		this.startedAt = now();
		this.byType = new Map(); // type -> { calls, tokens }
		this.ring = []; // { ts, type, cost }, pruned to 1h (~7.2k entries at 2 req/s)
		// Server-bucket estimate: refills continuously whether we're connected or
		// not (so does the server's — reconnect gaps credit themselves via the
		// elapsed time; no reset needed). Client-side guesswork: an early-warning
		// signal, not truth.
		this.bucketTokens = PLAYER_BUCKET_CAP;
		this.bucketUpdatedAt = now();
	}

	_refillBucket(t) {
		const elapsedSec = Math.max(0, t - this.bucketUpdatedAt) / 1000;
		this.bucketTokens = Math.min(
			PLAYER_BUCKET_CAP,
			this.bucketTokens + elapsedSec * PLAYER_REFILL_PER_SEC,
		);
		this.bucketUpdatedAt = t;
	}

	_prune(t) {
		const cutoff = t - HOUR;
		while (this.ring.length && this.ring[0].ts < cutoff) this.ring.shift();
	}

	// Count one request. Returns the post-charge bucket estimate so the caller
	// can warn when it runs low. (Clamped at 0: below that the server is
	// dropping us, "how negative" carries no extra signal.)
	record(type) {
		const t = this.now();
		const cost = costOf(type);
		let entry = this.byType.get(type);
		if (!entry) {
			entry = { calls: 0, tokens: 0 };
			this.byType.set(type, entry);
		}
		entry.calls++;
		entry.tokens += cost;
		this.ring.push({ ts: t, type, cost });
		this._prune(t);
		this._refillBucket(t);
		this.bucketTokens = Math.max(0, this.bucketTokens - cost);
		return this.bucketTokens;
	}

	// Aggregate view for /stats -> /admin/runtime. lastMinTokens is the headline:
	// sustained ceiling is refill * 60 = ~180 tokens/min per player.
	snapshot() {
		const t = this.now();
		this._prune(t);
		this._refillBucket(t);

		let lastMinCalls = 0;
		let lastMinTokens = 0;
		let lastHourTokens = 0;
		const minCutoff = t - MINUTE;
		for (const e of this.ring) {
			lastHourTokens += e.cost;
			if (e.ts >= minCutoff) {
				lastMinCalls++;
				lastMinTokens += e.cost;
			}
		}

		const byType = {};
		let totalCalls = 0;
		let totalTokens = 0;
		for (const [type, entry] of this.byType) {
			byType[type] = { calls: entry.calls, tokens: entry.tokens };
			totalCalls += entry.calls;
			totalTokens += entry.tokens;
		}

		return {
			startedAt: this.startedAt,
			totalCalls,
			totalTokens,
			lastMinCalls,
			lastMinTokens,
			lastHourCalls: this.ring.length,
			lastHourTokens,
			// Rounded for display; the raw float is an internal running estimate.
			bucket: {
				tokens: Math.round(this.bucketTokens * 10) / 10,
				cap: PLAYER_BUCKET_CAP,
				refillPerSec: PLAYER_REFILL_PER_SEC,
			},
			byType,
		};
	}
}

module.exports = {
	ApiLedger,
	classifyAppRequest,
	costOf,
	TOKEN_COSTS,
	PLAYER_BUCKET_CAP,
	PLAYER_REFILL_PER_SEC,
};
