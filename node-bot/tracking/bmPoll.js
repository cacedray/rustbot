// Pure helpers for the tracker's batched roster polling (unit-tested in
// bmPoll.test.js).
//
// Why batched: polling N tracked players used to cost N GET /players/{id} calls
// per minute *per bot instance*. With dozens tracked that sustained hundreds of
// requests/min from one IP and got the host Cloudflare-banned by BattleMetrics
// ("error code: 1006", HTTP 403 on everything). One roster read returns the
// whole current online set in a single call — poll cost no longer scales with
// the tracked count. (Error classification/backoff now lives in the bm-gateway,
// the stack's single BattleMetrics egress.)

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

module.exports = { parseOnlineSet, diffOnline };
