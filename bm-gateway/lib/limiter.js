// Global token-bucket budget for ALL upstream BattleMetrics calls, with two
// priority classes: "interactive" (a player typed !track and is waiting) drains
// before "background" (roster refresh ticks). The budget is the hard guarantee
// this host can never again produce ban-class traffic — whatever the rest of
// the stack does, at most BM_MAX_RPM requests/min leave for BattleMetrics.
//
// Admission is capped PER CLASS (maxQueued each), not by one shared cap: a
// background flood filling its own queue used to make the gateway refuse
// interactive requests too. Now background load can never starve interactive
// admission — the worst it does is slow it (grants still drain interactive
// first).

const PRIORITIES = ["interactive", "background"];

class QueueTimeoutError extends Error {
	constructor() {
		super("budget queue timeout");
		this.code = "queue-timeout";
	}
}

class QueueFullError extends Error {
	constructor() {
		super("budget queue full");
		this.code = "queue-full";
	}
}

class Limiter {
	constructor({
		ratePerMin = 25,
		burst = 5,
		queueTimeoutMs = 10000,
		maxQueued = 100,
		now = Date.now,
	} = {}) {
		this.ratePerMin = ratePerMin;
		this.burst = Math.max(1, burst);
		this.queueTimeoutMs = queueTimeoutMs;
		this.maxQueued = maxQueued;
		this.now = now;
		this.tokens = this.burst;
		this.lastRefill = now();
		this.queues = { interactive: [], background: [] };
		this.pumpTimer = null;
	}

	_refill() {
		const t = this.now();
		const elapsedMin = (t - this.lastRefill) / 60000;
		if (elapsedMin <= 0) return;
		this.tokens = Math.min(this.burst, this.tokens + elapsedMin * this.ratePerMin);
		this.lastRefill = t;
	}

	queuedCount() {
		return {
			interactive: this.queues.interactive.length,
			background: this.queues.background.length,
		};
	}

	// Resolve when a token is granted. Rejects with QueueTimeoutError /
	// QueueFullError so callers can answer 504/503 instead of hanging.
	// maxQueued caps THIS priority's queue only (see header).
	acquire(priority = "background") {
		if (!PRIORITIES.includes(priority)) priority = "background";
		this._refill();
		if (this.tokens >= 1 && this._queuedTotal() === 0) {
			this.tokens -= 1;
			return Promise.resolve();
		}
		if (this.queues[priority].length >= this.maxQueued) {
			return Promise.reject(new QueueFullError());
		}
		return new Promise((resolve, reject) => {
			this.queues[priority].push({
				resolve,
				reject,
				deadline: this.now() + this.queueTimeoutMs,
			});
		});
	}

	_queuedTotal() {
		return this.queues.interactive.length + this.queues.background.length;
	}

	// Grant tokens to waiters (interactive first) and time out stale ones.
	// Driven by a small interval in production; called directly in tests.
	pump() {
		this._refill();
		const t = this.now();
		for (const priority of PRIORITIES) {
			const queue = this.queues[priority];
			let i = 0;
			while (i < queue.length) {
				const waiter = queue[i];
				if (waiter.deadline <= t) {
					queue.splice(i, 1);
					waiter.reject(new QueueTimeoutError());
					continue;
				}
				if (this.tokens >= 1) {
					queue.splice(i, 1);
					this.tokens -= 1;
					waiter.resolve();
					continue;
				}
				i++;
			}
		}
	}

	start(intervalMs = 250) {
		if (this.pumpTimer) return;
		this.pumpTimer = setInterval(() => this.pump(), intervalMs);
		if (this.pumpTimer.unref) this.pumpTimer.unref();
	}

	stop() {
		if (this.pumpTimer) {
			clearInterval(this.pumpTimer);
			this.pumpTimer = null;
		}
	}
}

module.exports = { Limiter, QueueTimeoutError, QueueFullError };
