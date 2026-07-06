// Pure map-marker diff logic, extracted verbatim from RustPlusBot's polling so
// it can be snapshot-tested and shared by the per-server MarkerFeed. Marker
// `type` numbers (reverse-engineered, load-bearing):
//   1 = player (TEAM-SPECIFIC — each account sees its own team; never share)
//   3 = vending machine, 4 = CH47 (oil-call source), 5 = cargo, 8 = patrol heli
//
// These functions are server-global: everything team-flavored (who to announce
// to, coordinates rendering) stays with the per-bot caller.

// How close (world units) a CH47 marker must be to an oil-rig monument to count
// as "getting called".
const OIL_CALL_RADIUS = 600;

// Seed the known-marker id set at startup: everything EXCEPT cargo (5) and
// heli (8), so an event already in progress when the bot starts still fires a
// "spawned" announcement on the first real diff.
function seedIds(markers) {
	const ids = new Set();
	for (const marker of markers || []) {
		if (marker.type !== 8 && marker.type !== 5) ids.add(marker.id);
	}
	return ids;
}

// One poll pass: diff current markers against the known id set.
// -> { events: [{kind: "vending"|"heli"|"cargo"|"ch47", marker}],
//      nextIds, heliMarker, cargoMarker }
// heliMarker/cargoMarker are the CURRENT markers (null when absent) — the
// caller compares against its previous ones for down/left detection.
function diffMarkers(prevIds, markers) {
	const events = [];
	let heliMarker = null;
	let cargoMarker = null;
	const nextIds = new Set();

	for (const marker of markers || []) {
		nextIds.add(marker.id);
		if (!prevIds.has(marker.id)) {
			if (marker.type === 3) events.push({ kind: "vending", marker });
			if (marker.type === 8) events.push({ kind: "heli", marker });
			if (marker.type === 5) events.push({ kind: "cargo", marker });
			if (marker.type === 4) events.push({ kind: "ch47", marker });
		}
		if (marker.type === 8) heliMarker = marker;
		if (marker.type === 5) cargoMarker = marker;
	}

	return { events, nextIds, heliMarker, cargoMarker };
}

// True when a previously-tracked marker (heli/cargo) is gone from the current
// id set — i.e. heli down / cargo left.
function vanished(prevMarker, nextIds) {
	return !!(prevMarker && !nextIds.has(prevMarker.id));
}

// Which oil rigs a new CH47 marker is calling at: within OIL_CALL_RADIUS of the
// monument. `monuments` comes from the Rust+ map response.
function oilRigCalls(monuments, marker) {
	const near = (token) => {
		const rig = (monuments || []).find((m) => m.token === token);
		if (!rig || !marker) return false;
		const dx = rig.x - marker.x;
		const dy = rig.y - marker.y;
		return Math.sqrt(dx * dx + dy * dy) <= OIL_CALL_RADIUS;
	};
	return { large: near("large_oil_rig"), small: near("oil_rig_small") };
}

module.exports = { seedIds, diffMarkers, vanished, oilRigCalls, OIL_CALL_RADIUS };
