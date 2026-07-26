// Last-online bookkeeping for the web team panel: when was each CURRENT team
// member last seen online by the team poll. Kept separate from the teamTimes
// state machine on purpose — that machine's per-member state resets on every
// restart (sessions/AFK spells are only meaningful while observed), while
// these stamps are persisted on the backend bot doc and ride back in on
// /bots/start, so "last online 2d5h ago" survives redeploys.
//
// Map semantics: steamId -> epoch ms of the last poll that saw them online.
// A member the poll has NEVER seen online (and no persisted stamp) is simply
// absent -> the web renders "—" instead of a made-up age. Ex-teammates are
// pruned so the persisted doc can't grow without bound.

// One poll pass. prevMap: Map|null, prevOnlineIds: Set|null (null = first
// pass, nothing can "go offline" yet), members: team-poll roster.
// -> { map, onlineIds, wentOffline } — wentOffline flags a member observed
// online last pass who is now offline/gone (the caller's persist trigger).
function stepTeamLastOnline(prevMap, prevOnlineIds, members, now) {
	const map = new Map();
	const onlineIds = new Set();
	for (const m of members || []) {
		const id = String(m.steamId);
		if (m.isOnline) {
			map.set(id, now);
			onlineIds.add(id);
		} else if (prevMap && prevMap.has(id)) {
			map.set(id, prevMap.get(id));
		}
	}
	let wentOffline = false;
	if (prevOnlineIds) {
		for (const id of prevOnlineIds) {
			if (!onlineIds.has(id)) {
				wentOffline = true;
				break;
			}
		}
	}
	return { map, onlineIds, wentOffline };
}

// Map -> plain { steamId: ms } for the backend doc.
function serializeTeamLastOnline(map) {
	const out = {};
	if (!map || typeof map.forEach !== "function") return out;
	map.forEach((at, id) => {
		const n = Number(at) || 0;
		if (n > 0) out[String(id)] = n;
	});
	return out;
}

// Stored value -> Map. Tolerates null/garbage/legacy shapes (-> empty Map) so
// a malformed doc can never crash a bot start.
function deserializeTeamLastOnline(stored) {
	const map = new Map();
	if (!stored || typeof stored !== "object" || Array.isArray(stored)) return map;
	for (const id of Object.keys(stored)) {
		const n = Number(stored[id]) || 0;
		if (n > 0) map.set(String(id), n);
	}
	return map;
}

module.exports = {
	stepTeamLastOnline,
	serializeTeamLastOnline,
	deserializeTeamLastOnline,
};
