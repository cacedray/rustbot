// A refill-on-read token bucket, for budgets that are spent by people we do not
// control. In-game chat is open to whoever is in the team, and several commands
// spend an allowance that belongs to the whole fleet rather than to the sender:
// bm-gateway's upstream ceiling is shared by every bot of every tenant, and the
// Rust+ companion socket has a per-player bucket the GAME SERVER enforces by
// disconnecting. Neither of those can be handed to a stranger unmetered.
//
// Refill is computed on read rather than on a timer: a bot that sees no traffic
// for an hour should cost nothing while it waits, and there is no interval to
// forget to clear when a bot stops.
class TokenBucket {
	/**
	 * @param {object}   opts
	 * @param {number}   opts.capacity        burst size, in tokens
	 * @param {number}   opts.refillPerMinute sustained rate
	 * @param {function} [opts.now]           injectable clock, for tests
	 */
	constructor({ capacity, refillPerMinute, now = Date.now }) {
		this.capacity = capacity;
		this.refillPerMs = refillPerMinute / 60000;
		this.tokens = capacity;
		this._now = now;
		this.last = now();
	}

	/** Spend `cost` tokens if they are there. Returns false without spending if not. */
	take(cost = 1) {
		const now = this._now();
		// A clock that jumps backwards (NTP correction) must not mint tokens or
		// stall the bucket forever, so elapsed is floored at zero.
		const elapsed = Math.max(0, now - this.last);
		this.last = now;
		this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerMs);
		if (this.tokens < cost) return false;
		this.tokens -= cost;
		return true;
	}
}

module.exports = { TokenBucket };
