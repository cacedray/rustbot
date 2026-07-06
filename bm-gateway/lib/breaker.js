// Global circuit breaker for the BattleMetrics upstream. ONE breaker guards ALL
// traffic — the old per-tracker backoff meant a ban discovered by one bot was
// happily re-triggered by every other bot. Classification semantics are ported
// from node-bot/tracking/bmPoll.js (learned during the 2026-06 IP ban):
// hammering a Cloudflare ban only prolongs it, so back off hard and globally.

// Classify a failed upstream response into a backoff decision.
// -> { kind, backoffMs, detail } — kind: "ip-ban" | "auth" | "rate" | "net" |
// "http" | "notfound". backoffMs 0 means "an answer, not API trouble".
function classifyUpstream({ status, bodyText = "", retryAfter, netError, message }) {
	if (netError) {
		return { kind: "net", backoffMs: 2 * 60 * 1000, detail: message || "network error" };
	}
	// A 404 is an answer about that one resource (unknown player id), not API trouble.
	if (status === 404) return { kind: "notfound", backoffMs: 0, detail: "HTTP 404" };
	if (status === 403 && bodyText.includes("error code: 1006")) {
		return {
			kind: "ip-ban",
			backoffMs: 30 * 60 * 1000,
			detail: "Cloudflare IP ban (error 1006) — BattleMetrics has banned this host's IP",
		};
	}
	if (status === 401 || status === 403) {
		return {
			kind: "auth",
			backoffMs: 30 * 60 * 1000,
			detail: `HTTP ${status} (token rejected or blocked)`,
		};
	}
	if (status === 429) {
		const ra = Number(retryAfter);
		const backoffMs = Number.isFinite(ra) && ra > 0 ? ra * 1000 : 5 * 60 * 1000;
		return { kind: "rate", backoffMs, detail: "HTTP 429 rate limited" };
	}
	return { kind: "http", backoffMs: 5 * 60 * 1000, detail: `HTTP ${status}` };
}

class Breaker {
	// disabledReason: "disabled" (BM_DISABLED=true) or "no-token" — a permanently
	// open breaker that never half-opens.
	constructor({ now = Date.now, disabledReason = null } = {}) {
		this.now = now;
		this.disabledReason = disabledReason;
		this.state = null; // { kind, until, detail, since }
		this.probing = false;
		this.trips = 0;
	}

	// "closed"  -> call upstream normally
	// "probe"   -> backoff expired; exactly one caller may try upstream
	// "open"    -> reply blocked, no upstream call
	gate() {
		if (this.disabledReason) return "open";
		if (!this.state) return "closed";
		if (this.now() < this.state.until) return "open";
		if (this.probing) return "open";
		this.probing = true;
		return "probe";
	}

	onSuccess() {
		if (this.state) console.log("[breaker] upstream healthy again — closing");
		this.state = null;
		this.probing = false;
	}

	onFailure(classified) {
		this.probing = false;
		if (classified.backoffMs <= 0) return; // an answer (404), not trouble
		const until = this.now() + classified.backoffMs;
		const changedKind = !this.state || this.state.kind !== classified.kind;
		this.state = {
			kind: classified.kind,
			detail: classified.detail,
			until,
			since: this.state ? this.state.since : this.now(),
		};
		this.trips++;
		if (changedKind) {
			console.log(
				`[breaker] open (${classified.kind}): ${classified.detail}; backing off ${Math.round(classified.backoffMs / 60000)}m`,
			);
		}
	}

	// The payload callers (and the admin panel) see while blocked.
	blockedInfo() {
		if (this.disabledReason) {
			return {
				blocked: true,
				kind: this.disabledReason,
				until: null,
				detail:
					this.disabledReason === "no-token"
						? "no BattleMetrics token configured"
						: "gateway disabled by configuration (BM_DISABLED)",
			};
		}
		if (!this.state) return { blocked: false };
		return {
			blocked: true,
			kind: this.state.kind,
			until: this.state.until,
			detail: this.state.detail,
			since: this.state.since,
		};
	}
}

module.exports = { Breaker, classifyUpstream };
