// (De)serialization for the persisted !track list.
//
// The tracker keeps players in-memory as Map<bmPlayerId, { trackedName, lastName, online }>,
// but only the durable part is persisted: a plain { bmPlayerId: trackedName } object on the
// bot doc. `lastName`/`online` are runtime state (re-derived from the roster on load). The
// stored shape is unchanged from when the value was called `name`, so old lists load as-is —
// that remembered name simply becomes the trackedName label. These two pure helpers convert
// between the two so the round-trip can be unit-tested without any I/O.

// In-memory Map<id, {trackedName, ...}>  ->  plain { id: trackedName } for the backend.
function serializeTracked(trackedMap) {
	const out = {};
	if (!trackedMap || typeof trackedMap.forEach !== "function") return out;
	trackedMap.forEach((info, id) => {
		if (id == null || id === "") return;
		const label = info && (info.trackedName || info.name);
		out[String(id)] = label ? String(label) : "";
	});
	return out;
}

// Backend value -> [{ id, name }] to re-seed the tracker. Accepts the canonical
// { id: name } object, an array of { id, name }, or null/garbage (-> []), so a malformed
// or legacy stored value can never crash startup.
function deserializeTracked(stored) {
	if (!stored) return [];
	if (Array.isArray(stored)) {
		return stored
			.filter((e) => e && e.id != null && e.id !== "")
			.map((e) => ({ id: String(e.id), name: e.name ? String(e.name) : "" }));
	}
	if (typeof stored === "object") {
		return Object.keys(stored)
			.filter((id) => id != null && id !== "")
			.map((id) => {
				const v = stored[id];
				const name = typeof v === "string" ? v : v && v.name ? String(v.name) : "";
				return { id: String(id), name };
			});
	}
	return [];
}

module.exports = { serializeTracked, deserializeTracked };
