// Pure helpers for the tracker's batched BattleMetrics polling (unit-tested in
// bmPoll.test.js).
//
// Why batched: polling N tracked players used to cost N GET /players/{id} calls
// per minute *per bot instance*. With dozens tracked that sustained hundreds of
// requests/min from one IP and got the host Cloudflare-banned by BattleMetrics
// ("error code: 1006", HTTP 403 on everything). One GET /servers/{id}?include=player
// returns the whole current online roster in a single call — poll cost no longer
// scales with the tracked count.

// Extract the set of online BM player ids from a GET /servers/{id}?include=player
// response body. Returns a Set<string>, or null if the shape isn't what we expect
// (treat as "no data", not "everyone offline").
function parseOnlineSet(body) {
	const included = body && body.data && Array.isArray(body.included) ? body.included : null;
	if (!included) return null;
	const set = new Set();
	for (const item of included) {
		if (item && item.type === "player" && item.id != null) set.add(String(item.id));
	}
	return set;
}

// Diff the tracked map against the current online set. Mutates each entry's
// .online to the new state and returns the transitions to announce:
// [{ id, name, online }]. A tracked id absent from the set counts as offline.
function diffOnline(tracked, onlineSet) {
	const transitions = [];
	for (const [id, info] of tracked) {
		const online = onlineSet.has(String(id));
		if (online !== info.online) {
			info.online = online;
			transitions.push({ id, name: info.name, online });
		}
	}
	return transitions;
}

// Classify a failed BattleMetrics request (axios error) into a backoff decision.
// -> { kind, backoffMs, detail } — kind: "ip-ban" | "auth" | "rate" | "net" | "http".
// The Cloudflare IP ban comes back as HTTP 403 with a plain-text "error code: 1006"
// body; hammering during a ban only prolongs it, so back off hard.
function classifyBmError(err) {
	const resp = err && err.response;
	if (!resp) return { kind: "net", backoffMs: 2 * 60 * 1000, detail: (err && err.message) || "network error" };
	const status = resp.status;
	// A 404 is an answer about that one resource (unknown player id), not API trouble.
	if (status === 404) return { kind: "notfound", backoffMs: 0, detail: "HTTP 404" };
	const body = typeof resp.data === "string" ? resp.data : JSON.stringify(resp.data || "");
	if (status === 403 && body.includes("error code: 1006"))
		return {
			kind: "ip-ban",
			backoffMs: 30 * 60 * 1000,
			detail: "Cloudflare IP ban (error 1006) — BattleMetrics has banned this host's IP",
		};
	if (status === 401 || status === 403)
		return { kind: "auth", backoffMs: 30 * 60 * 1000, detail: `HTTP ${status} (token rejected or blocked)` };
	if (status === 429) {
		const ra = Number(resp.headers && resp.headers["retry-after"]);
		const backoffMs = Number.isFinite(ra) && ra > 0 ? ra * 1000 : 5 * 60 * 1000;
		return { kind: "rate", backoffMs, detail: "HTTP 429 rate limited" };
	}
	return { kind: "http", backoffMs: 5 * 60 * 1000, detail: `HTTP ${status}` };
}

module.exports = { parseOnlineSet, diffOnline, classifyBmError };
