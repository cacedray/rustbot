// The one path every BattleMetrics request takes:
//
//   cache/inflight  ->  breaker gate  ->  budget (limiter)  ->  breaker re-check  ->  upstream  ->  ledger
//
// Cached data is served even while the breaker is open (stale-ish data beats
// none during a ban). A miss while open is answered "blocked" instantly with
// zero upstream traffic; the gate is re-checked after the budget queue too, so
// a trip mid-wait blocks everything already admitted. Every upstream outcome
// feeds the breaker and the ledger, so state is global and observable.

const { withCache } = require("./ttlCache.js");
const { classifyUpstream } = require("./breaker.js");

// A 404 is an answer worth remembering briefly: a garbage id (unknown player/
// server) repeated by callers used to go upstream every single time. Upstream
// 404s are cached under this sentinel for NOTFOUND_TTL_MS — clamped to the
// family's positive TTL so a negative answer never outlives a positive one —
// and re-answered as the same 404 the caller would get fresh (counted as a
// cache hit, not an upstream call).
const NOTFOUND = Symbol("notfound");
const NOTFOUND_TTL_MS = 60 * 1000;

class GatewayError extends Error {
	constructor(status, payload) {
		super(payload.detail || payload.error || "gateway error");
		this.status = status;
		this.payload = payload;
	}
}

function createPipeline({ bmClient, limiter, breaker, cache, ledger, callerQuota = null }) {
	const inflight = new Map();

	// -> resolves with the upstream BM JSON body; throws GatewayError with the
	// HTTP status + payload the gateway should answer with.
	//
	// `notFoundTtlMs` overrides how long a 404 is remembered. It defaults to the
	// family's positive TTL clamped to a minute, which is right for data that
	// changes — but "there is no player with this id" does not change, and a
	// caller feeding garbage ids is exactly the traffic worth absorbing.
	async function request({ family, cacheKey, ttlMs, priority, call, caller, notFoundTtlMs }) {
		const { value, source } = await withCache(cache, inflight, cacheKey, ttlMs, () =>
			callUpstream({ family, priority, call, caller }),
		);
		if (source !== "upstream") ledger.recordCacheHit(family);
		if (value === NOTFOUND) {
			// withCache just stored the sentinel at the positive TTL — re-stamp
			// it at the negative TTL, then answer the same 404 a fresh upstream
			// miss would produce.
			if (source === "upstream") {
				cache.set(cacheKey, NOTFOUND, notFoundTtlMs || Math.min(ttlMs, NOTFOUND_TTL_MS));
			}
			throw new GatewayError(404, { error: "notfound" });
		}
		return value;
	}

	async function callUpstream({ family, priority, call, caller }) {
		const gate = breaker.gate();
		if (gate === "open") {
			ledger.recordBlocked(family);
			throw new GatewayError(503, breaker.blockedInfo());
		}

		// Charged here rather than at the route, so a caller pays only for the
		// requests that really reach BattleMetrics. Before the limiter, so a
		// flooding caller never occupies a place in the shared queue.
		if (callerQuota && !callerQuota.take(caller)) {
			ledger.recordError({ family, kind: "caller-quota", detail: `caller ${caller || "anonymous"}` });
			throw new GatewayError(429, {
				error: "caller-quota",
				detail: "this caller's share of the BattleMetrics budget is spent",
			});
		}

		try {
			await limiter.acquire(priority);
		} catch (err) {
			// A probe slot must not leak when the budget queue rejected us.
			if (gate === "probe") breaker.probing = false;
			ledger.recordError({ family, kind: err.code, detail: err.message });
			throw new GatewayError(504, { error: err.code || "budget-exhausted" });
		}

		// The queue wait can outlive breaker health: a request admitted through
		// the gate while closed must not fire upstream after a trip (up to a
		// burst's worth used to slip out here). openNow() is the hard-open test
		// only — it never claims the probe slot, so a probe re-checking itself
		// passes. The just-granted token is not refunded: while blocked no
		// upstream traffic happens anyway, so budget thrift is moot.
		if (breaker.openNow()) {
			ledger.recordBlocked(family);
			throw new GatewayError(503, breaker.blockedInfo());
		}

		let res;
		try {
			res = await call(bmClient);
		} catch (err) {
			// Network/timeout — no HTTP status to mirror.
			const classified = classifyUpstream({ netError: true, message: err.message });
			breaker.onFailure(classified);
			ledger.recordError({ family, kind: classified.kind, detail: classified.detail });
			throw new GatewayError(503, failurePayload(classified));
		}

		if (res.ok) {
			breaker.onSuccess();
			ledger.recordUpstream({ family, path: res.path, status: res.status, ms: res.ms });
			return res.bodyJson;
		}

		const classified = classifyUpstream({
			status: res.status,
			bodyText: res.bodyText,
			retryAfter: res.retryAfter,
		});
		breaker.onFailure(classified);
		ledger.recordUpstream({ family, path: res.path, status: res.status, ms: res.ms });
		ledger.recordError({
			family,
			path: res.path,
			status: res.status,
			kind: classified.kind,
			detail: classified.detail,
		});

		if (classified.kind === "notfound") {
			// Returned (not thrown) so withCache negative-caches it; request()
			// turns the sentinel back into the caller's 404.
			return NOTFOUND;
		}
		throw new GatewayError(503, failurePayload(classified));
	}

	// The failure just fed the breaker. If that opened it (ban-class kinds
	// trip on one, transient kinds on a repeat pattern) answer the blocked
	// contract so callers degrade instead of retrying; a lone transient
	// failure reports itself without claiming a block — retrying is fine.
	function failurePayload(classified) {
		const info = breaker.blockedInfo();
		if (info.blocked) return info;
		return { blocked: false, error: "upstream", kind: classified.kind, detail: classified.detail };
	}

	return { request, inflight };
}

module.exports = { createPipeline, GatewayError };
