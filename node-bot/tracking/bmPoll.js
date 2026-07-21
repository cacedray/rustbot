// Pure helpers for the tracker's batched roster polling (unit-tested in
// bmPoll.test.js).
//
// Why batched: one roster read returns the whole current online set — WITH each
// online player's current name — in a single call, so poll cost never scales
// with the tracked count. (Polling one GET /players/{id} per tracked player, times
// stacked duplicate bots, is what got the host Cloudflare-banned in 2026-06 —
// "error code: 1006".) Everyone is keyed by their stable BM player id; the roster
// also carries the CURRENT name, so a tracked player who renamed is still matched
// by id and we can announce "NewName (trackedName, id)".

// Map<bmId(string), currentName> from a GET /servers/{id}?include=player body.
// Returns null if the shape isn't what we expect (treat as "no data", NOT
// "everyone offline" — a Cloudflare HTML ban page must never read as an empty roster).
function parseOnlineMap(body) {
	const included = body && body.data && Array.isArray(body.included) ? body.included : null;
	if (!included) return null;
	const map = new Map();
	for (const item of included) {
		if (item && item.type === "player" && item.id != null) {
			const name =
				item.attributes && item.attributes.name != null ? String(item.attributes.name) : "";
			map.set(String(item.id), name);
		}
	}
	return map;
}

// Resolve a typed !track query against the current online roster. Case-insensitive:
// exact-name matches win; only if there are none do we fall back to substring
// ("contains") matches. Returns the chosen tier as [{ id, name }] (name = the
// roster's current name for that player). The caller decides on 0 / 1 / >1.
// Roster-only by design: you can name-bind someone only while they're online —
// offline players are tracked by id via !tracki.
function matchRosterName(onlineMap, query) {
	const q = String(query == null ? "" : query).trim().toLowerCase();
	if (!q || !onlineMap) return [];
	const exact = [];
	const partial = [];
	for (const [id, name] of onlineMap) {
		const n = String(name || "").toLowerCase();
		if (n === q) exact.push({ id, name });
		else if (n.includes(q)) partial.push({ id, name });
	}
	return exact.length ? exact : partial;
}

// Diff the tracked map against the current online map. Mutates each entry:
//   - refreshes .lastName from the roster while the player is online, so a rename
//     is captured even without a transition (and the eventual "left" line shows
//     the freshest name we saw);
//   - flips .online on a transition.
// Returns the transitions to announce: [{ id, trackedName, currentName, online }].
// currentName is the roster name on a join and the last-known name on a leave (the
// player is no longer in the roster, so there's nothing fresher to read).
function diffOnlineNamed(tracked, onlineMap) {
	const transitions = [];
	for (const [id, info] of tracked) {
		const key = String(id);
		const online = onlineMap.has(key);
		if (online) {
			const fresh = onlineMap.get(key);
			if (fresh) info.lastName = fresh;
		}
		if (online !== info.online) {
			info.online = online;
			transitions.push({
				id: key,
				trackedName: info.trackedName,
				currentName: online ? onlineMap.get(key) || info.lastName : info.lastName,
				online,
			});
		}
	}
	return transitions;
}

// [{ id, name }] from a GET /players?filter[search]= body (gateway
// /v1/players/search). Returns null when the shape isn't what we expect —
// same "no data ≠ nobody found" contract as parseOnlineMap.
function parsePlayerSearch(body) {
	if (!body || !Array.isArray(body.data)) return null;
	const out = [];
	for (const item of body.data) {
		if (item && item.type === "player" && item.id != null) {
			const name =
				item.attributes && item.attributes.name != null ? String(item.attributes.name) : "";
			out.push({ id: String(item.id), name });
		}
	}
	return out;
}

module.exports = { parseOnlineMap, matchRosterName, diffOnlineNamed, parsePlayerSearch };
