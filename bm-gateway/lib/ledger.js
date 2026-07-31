// Request ledger: the oversight half of the gateway. Every upstream call,
// cache hit, blocked reply and error is counted per endpoint family and kept
// in small ring buffers, so the admin panel can show exactly what this host is
// doing to BattleMetrics (and prove what it is NOT doing).

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const HOURLY_SLOTS = 24;

class Ledger {
	constructor({ now = Date.now, ringSize = 100 } = {}) {
		this.now = now;
		this.ringSize = ringSize;
		this.families = new Map(); // family -> { upstreamTimes: number[], totals }
		this.recentCalls = [];
		this.recentErrors = [];
		// Hourly upstream-call buckets for the admin overview's 24h bar chart:
		// [{ start: hour-aligned epoch ms, count }], newest last, pruned to 24h.
		// Kept separately from upstreamTimes (1h window) — this survives a day.
		this.hourly = [];
		this.startedAt = now();
	}

	_family(name) {
		let fam = this.families.get(name);
		if (!fam) {
			fam = {
				upstreamTimes: [], // timestamps of upstream calls (pruned to 1h)
				upstreamTotal: 0,
				cacheHits: 0,
				blocked: 0,
				errors: 0,
			};
			this.families.set(name, fam);
		}
		return fam;
	}

	_push(ring, entry) {
		ring.push(entry);
		if (ring.length > this.ringSize) ring.shift();
	}

	recordUpstream({ family, path, status, ms }) {
		const fam = this._family(family);
		const t = this.now();
		fam.upstreamTimes.push(t);
		fam.upstreamTotal++;
		this._prune(fam, t);
		this._push(this.recentCalls, { ts: t, family, path, status, ms });
		const hourStart = t - (t % HOUR);
		const last = this.hourly[this.hourly.length - 1];
		if (last && last.start === hourStart) last.count++;
		else this.hourly.push({ start: hourStart, count: 1 });
		while (this.hourly.length && this.hourly[0].start < t - HOURLY_SLOTS * HOUR) {
			this.hourly.shift();
		}
	}

	recordCacheHit(family) {
		this._family(family).cacheHits++;
	}

	recordBlocked(family) {
		this._family(family).blocked++;
	}

	recordError({ family, path, status, kind, detail }) {
		const fam = this._family(family);
		fam.errors++;
		this._push(this.recentErrors, {
			ts: this.now(),
			family,
			path,
			status: status == null ? null : status,
			kind: kind || null,
			detail: detail || null,
		});
	}

	_prune(fam, t) {
		const cutoff = t - HOUR;
		while (fam.upstreamTimes.length && fam.upstreamTimes[0] < cutoff) {
			fam.upstreamTimes.shift();
		}
	}

	// Aggregate view for /stats.
	snapshot() {
		const t = this.now();
		const counters = {};
		let upstreamLastMin = 0;
		let upstreamLastHour = 0;
		for (const [name, fam] of this.families) {
			this._prune(fam, t);
			const m1 = fam.upstreamTimes.filter((ts) => ts >= t - MINUTE).length;
			const h1 = fam.upstreamTimes.length;
			upstreamLastMin += m1;
			upstreamLastHour += h1;
			counters[name] = {
				upstreamLastMin: m1,
				upstreamLastHour: h1,
				upstreamTotal: fam.upstreamTotal,
				cacheHits: fam.cacheHits,
				blocked: fam.blocked,
				errors: fam.errors,
			};
		}
		// 24 hour buckets oldest→newest; the last slot is the in-progress hour.
		// Dense (zero-filled) so the chart never has to guess at gaps.
		const currentHour = t - (t % HOUR);
		const upstreamByHour = new Array(HOURLY_SLOTS).fill(0);
		for (const b of this.hourly) {
			const idx = HOURLY_SLOTS - 1 - Math.floor((currentHour - b.start) / HOUR);
			if (idx >= 0 && idx < HOURLY_SLOTS) upstreamByHour[idx] = b.count;
		}
		return {
			startedAt: this.startedAt,
			uptimeSec: Math.floor((t - this.startedAt) / 1000),
			upstreamLastMin,
			upstreamLastHour,
			upstreamByHour,
			counters,
			recentCalls: [...this.recentCalls].reverse(),
			recentErrors: [...this.recentErrors].reverse(),
		};
	}
}

module.exports = { Ledger };
