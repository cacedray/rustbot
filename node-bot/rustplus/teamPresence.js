// Teammate server join/leave detection between two team-info polls (the same
// 1/s poll the death checker rides). Pure diff by steamId so it's testable.
//
// Rules:
// - isOnline flipping false->true = joined the server; true->false = left.
// - A member who's new to the TEAM only announces if they arrive online
//   (joining the team while playing reads fine as "is online").
// - A member who left the team announces nothing — that's a roster change,
//   not a connection change.
function diffTeamPresence(prevMembers, currMembers) {
	const prev = new Map(
		(prevMembers || []).map((m) => [String(m.steamId), m]),
	);
	const joined = [];
	const left = [];
	for (const m of currMembers || []) {
		const was = prev.get(String(m.steamId));
		if (!was) {
			if (m.isOnline) joined.push(m.name);
			continue;
		}
		if (m.isOnline && !was.isOnline) joined.push(m.name);
		if (!m.isOnline && was.isOnline) left.push(m.name);
	}
	return { joined, left };
}

module.exports = { diffTeamPresence };
