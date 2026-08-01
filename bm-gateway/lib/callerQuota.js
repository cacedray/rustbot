// Per-caller share of the global upstream budget.
//
// The limiter holds ONE bucket for the whole stack (BM_MAX_RPM), and its
// interactive queue drains before the background one. That is the right shape
// for fairness between request KINDS and no shape at all for fairness between
// TENANTS: one bot issuing interactive player lookups with ever-new ids empties
// the bucket, and every other bot's background roster poll then sits in the
// queue until it times out. Tracking dies platform-wide, silently, for as long
// as the flood lasts.
//
// So every caller also gets a small bucket of its own. It is charged only for
// requests that will actually go upstream — a cache hit costs a caller nothing,
// which is what makes a normal bot's roster poll free once another bot on the
// same server has warmed it.

const DEFAULT_RATE_PER_MIN = 15;
const DEFAULT_BURST = 15;
// A caller idle this long is forgotten. Bots come and go (stop, redeploy, a
// user pairing a new server), and an unbounded map keyed on caller id is a slow
// leak in a process that is meant to run for months.
const IDLE_EVICT_MS = 30 * 60 * 1000;

class CallerQuota {
	constructor({ ratePerMin = DEFAULT_RATE_PER_MIN, burst = DEFAULT_BURST, now = Date.now } = {}) {
		this.ratePerMin = ratePerMin;
		this.burst = burst;
		this._now = now;
		this.buckets = new Map(); // callerId -> { tokens, last }
		this.refused = 0;
	}

	/**
	 * Spend one token for `callerId`. Returns true when the caller may proceed.
	 * Callers that send no id share one bucket rather than being unlimited: an
	 * unidentified caller is exactly the one you least want unmetered.
	 */
	take(callerId) {
		const key = callerId ? String(callerId).slice(0, 64) : "anonymous";
		const now = this._now();
		let bucket = this.buckets.get(key);
		if (!bucket) {
			bucket = { tokens: this.burst, last: now };
			this.buckets.set(key, bucket);
		}
		const elapsed = Math.max(0, now - bucket.last);
		bucket.last = now;
		bucket.tokens = Math.min(this.burst, bucket.tokens + (elapsed * this.ratePerMin) / 60000);
		if (bucket.tokens < 1) {
			this.refused += 1;
			return false;
		}
		bucket.tokens -= 1;
		return true;
	}

	/** Drop callers that have not been seen for a while. */
	sweep() {
		const cutoff = this._now() - IDLE_EVICT_MS;
		for (const [key, bucket] of this.buckets) {
			if (bucket.last < cutoff) this.buckets.delete(key);
		}
	}

	snapshot() {
		return { callers: this.buckets.size, refused: this.refused, ratePerMin: this.ratePerMin };
	}
}

module.exports = { CallerQuota, DEFAULT_RATE_PER_MIN, DEFAULT_BURST, IDLE_EVICT_MS };
