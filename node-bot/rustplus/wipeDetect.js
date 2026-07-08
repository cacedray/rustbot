// Map-wipe detection. Rust servers wipe at least monthly (force wipe = first
// Thursday); every paired smart device ceases to exist and a replacement pairs
// under a NEW entity id — worse, the fresh map re-issues ids, so a stale stored
// id can silently point at someone else's entity. After a wipe the whole stored
// device map is garbage and must be purged.
//
// Rather than trusting a calendar we fingerprint the server via Rust+ getInfo:
// `wipeTime` (unix seconds of the last wipe) is the primary signal, with
// `seed` + `mapSize` as a fallback for servers that misreport wipeTime. The
// fingerprint is persisted per bot in the backend so a wipe that happens while
// the bot is offline is still caught on the next start. Wipes always come with
// a server restart, so the post-reconnect check is the moment they surface.

// AppInfo -> comparable fingerprint { wipeTime, seed, mapSize } (strings, so a
// backend JSON round-trip compares clean). Null when there's no info to read.
function wipeStateFromInfo(info) {
	if (!info) return null;
	return {
		wipeTime: String(info.wipeTime != null ? info.wipeTime : 0),
		seed: String(info.seed != null ? info.seed : 0),
		mapSize: String(info.mapSize != null ? info.mapSize : 0),
	};
}

// A usable baseline has all three fields (the backend answers {} before the
// first one is persisted; partial data from older writes doesn't count either).
function isCompleteWipeState(state) {
	return !!(
		state &&
		state.wipeTime != null &&
		state.seed != null &&
		state.mapSize != null
	);
}

// Did the server wipe between `stored` and `current`? Any fingerprint field
// changing counts (new wipeTime = wiped; new seed/mapSize = new map). No or
// incomplete baseline is NOT a wipe — the caller adopts the current state
// silently instead of purging on first sight.
function hasWipeHappened(stored, current) {
	if (!isCompleteWipeState(stored) || !isCompleteWipeState(current)) {
		return false;
	}
	return (
		stored.wipeTime !== current.wipeTime ||
		stored.seed !== current.seed ||
		stored.mapSize !== current.mapSize
	);
}

module.exports = { wipeStateFromInfo, isCompleteWipeState, hasWipeHappened };
