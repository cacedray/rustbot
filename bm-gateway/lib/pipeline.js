// The one path every BattleMetrics request takes:
//
//   cache/inflight  ->  breaker gate  ->  budget (limiter)  ->  upstream  ->  ledger
//
// Cached data is served even while the breaker is open (stale-ish data beats
// none during a ban). A miss while open is answered "blocked" instantly with
// zero upstream traffic. Every upstream outcome feeds the breaker and the
// ledger, so state is global and observable.

const { withCache } = require("./ttlCache.js");
const { classifyUpstream } = require("./breaker.js");

class GatewayError extends Error {
	constructor(status, payload) {
		super(payload.detail || payload.error || "gateway error");
		this.status = status;
		this.payload = payload;
	}
}

function createPipeline({ bmClient, limiter, breaker, cache, ledger }) {
	const inflight = new Map();

	// -> resolves with the upstream BM JSON body; throws GatewayError with the
	// HTTP status + payload the gateway should answer with.
	async function request({ family, cacheKey, ttlMs, priority, call }) {
		const { value, source } = await withCache(cache, inflight, cacheKey, ttlMs, () =>
			callUpstream({ family, priority, call }),
		);
		if (source !== "upstream") ledger.recordCacheHit(family);
		return value;
	}

	async function callUpstream({ family, priority, call }) {
		const gate = breaker.gate();
		if (gate === "open") {
			ledger.recordBlocked(family);
			throw new GatewayError(503, breaker.blockedInfo());
		}

		try {
			await limiter.acquire(priority);
		} catch (err) {
			// A probe slot must not leak when the budget queue rejected us.
			if (gate === "probe") breaker.probing = false;
			ledger.recordError({ family, kind: err.code, detail: err.message });
			throw new GatewayError(504, { error: err.code || "budget-exhausted" });
		}

		let res;
		try {
			res = await call(bmClient);
		} catch (err) {
			// Network/timeout — no HTTP status to mirror.
			const classified = classifyUpstream({ netError: true, message: err.message });
			breaker.onFailure(classified);
			ledger.recordError({ family, kind: classified.kind, detail: classified.detail });
			throw new GatewayError(503, { ...breaker.blockedInfo() });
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
			throw new GatewayError(404, { error: "notfound" });
		}
		// The failure just opened (or re-opened) the breaker — tell the caller
		// it's blocked so it can degrade immediately instead of retrying.
		throw new GatewayError(503, { ...breaker.blockedInfo() });
	}

	return { request, inflight };
}

module.exports = { createPipeline, GatewayError };
