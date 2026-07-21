// (De)serialization for the persisted map groups (live dashboard "add group").
//
// The GroupTracker keeps groups in-memory as
//   Map<name, { x, y, members: Map<bmId, { name, online }> }>
// but only the durable part is persisted: { name: { x, y, members: { bmId:
// name } } } on the bot doc (RustPlusBot.trackedGroups). `online` is runtime
// state, re-derived from the roster on load — same contract as
// trackedPlayersStore.js. Pure helpers so the round-trip is unit-testable.

// In-memory Map -> plain object for the backend.
function serializeGroups(groupsMap) {
	const out = {};
	if (!groupsMap || typeof groupsMap.forEach !== "function") return out;
	groupsMap.forEach((g, name) => {
		if (name == null || name === "") return;
		const members = {};
		if (g && g.members && typeof g.members.forEach === "function") {
			g.members.forEach((info, id) => {
				if (id == null || id === "") return;
				members[String(id)] = info && info.name ? String(info.name) : "";
			});
		}
		out[String(name)] = {
			x: g && Number.isFinite(Number(g.x)) ? Number(g.x) : 0,
			y: g && Number.isFinite(Number(g.y)) ? Number(g.y) : 0,
			members,
		};
	});
	return out;
}

// Backend value -> [{ name, x, y, members: [{ id, name }] }] to re-seed the
// tracker. Tolerates null/garbage (-> []) so a malformed stored value can
// never crash startup.
function deserializeGroups(stored) {
	if (!stored || typeof stored !== "object" || Array.isArray(stored)) return [];
	return Object.keys(stored)
		.filter((name) => name !== "")
		.map((name) => {
			const g = stored[name] && typeof stored[name] === "object" ? stored[name] : {};
			const members = [];
			if (g.members && typeof g.members === "object" && !Array.isArray(g.members)) {
				for (const id of Object.keys(g.members)) {
					if (id === "") continue;
					const v = g.members[id];
					members.push({ id: String(id), name: typeof v === "string" ? v : "" });
				}
			}
			return {
				name: String(name),
				x: Number(g.x) || 0,
				y: Number(g.y) || 0,
				members,
			};
		});
}

module.exports = { serializeGroups, deserializeGroups };
