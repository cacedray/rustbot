// Extra map features from the RustMaps v4 API: water wells and god rocks, the
// two things players ask "where is the nearest..." about that NOTHING we already
// fetch can answer (rustmapsMonuments.test.js covers the pure half).
//
// WHY A THIRD SOURCE. Verified 2026-07-30 against a live 4500 map:
//   * Rust+ getMap lists 65 monuments and includes NEITHER - no water wells, no
//     rocks of any kind. It only knows the named, labelled monuments.
//   * BattleMetrics' rust_maps block DOES know they exist ("Water Well": 6,
//     "Tiny God Rock": 19, "Medium God Rock": 4, "Large God Rock": 2) but its
//     `monuments` field is a deduped array of TYPE NAMES and `monumentCounts` is
//     name -> count. There are no coordinates anywhere in the BM payload.
// So placing them needs api.rustmaps.com/v4/maps/{mapId}, which is the only
// source with positions. It is key-gated (401 without one, X-API-Key header).
//
// COORDINATE SYSTEM. RustMaps returns coordinates CENTRED on the map origin
// (roughly [-size/2, +size/2] on both axes); Rust+ uses [0, size]. The transform
// is therefore `world = rustmaps + size/2` on both axes with NO Y flip. That is
// not an assumption - it was cross-checked against Rust+'s own getMap output for
// eight shared monuments on the same server, agreeing to within 1 unit (the
// rounding in RustMaps' integers):
//
//     Launch Site  3071,3234 vs 3071,3233     Junkyard      977,3468 vs 977,3468
//     Bandit Town  2471,1699 vs 2471,1699     Powerplant   2935,3915 vs 2934,3914
//     Outpost      2187,2800 vs 2187,2800     Sphere Tank  2536,3510 vs 2535,3510
//     Excavator    2945,1121 vs 2944,1121     Satellite    2418, 894 vs 2418, 894
//
// If a future save version ever flips an axis, that table is the regression
// test: pick any two of those monuments and compare against getMap again.

// RustMaps type name -> the kind the web renders. Matched by PATTERN, not by
// exact string, because every one of these has prefab variants (Water Well A..E,
// Tiny/Medium/Large God Rock) and new letters appear with map updates.
//
// Anvil Rock and "3 Wall Rock" are the same family and come back in the same
// response; they are deliberately NOT included, because they were not asked for.
// Adding one is a single entry here plus a marker style.
const KINDS = Object.freeze([
	{ kind: "waterwell", test: (t) => /^water well\b/i.test(t) },
	{ kind: "godrock", test: (t) => /\bgod rock$/i.test(t) },
]);

function kindOf(type) {
	const found = KINDS.find((k) => k.test(String(type || "")));
	return found ? found.kind : null;
}

// "Water Well A" -> "Water Well": the trailing letter is the prefab variant and
// means nothing to a player standing next to it. God rock SIZES are kept, since
// tiny-vs-large is the difference between a rock you can hide a box behind and
// one you can build a base in.
function labelFor(type) {
	return /^water well\b/i.test(type) ? "Water Well" : String(type);
}

// A v4 /maps/{id} body -> [{ kind, label, x, y }] in RUST+ world coordinates.
// Returns [] rather than throwing on any unexpected shape: this is a cosmetic
// map layer, and a RustMaps schema change must never break the dashboard.
//
// `mapSize` is our own from getInfo, NOT RustMaps' - the centring offset has to
// come from the world we are actually connected to. A body whose `size`
// disagrees is refused outright: it describes a different map, and silently
// drawing another world's wells at plausible-looking positions is worse than
// drawing none (the same failure mode sameWorld() guards in rustmapsOverlay).
function parseMonuments(body, mapSize) {
	const size = Number(mapSize);
	if (!size || !Number.isFinite(size)) return [];
	const data = body && body.data;
	const list = data && Array.isArray(data.monuments) ? data.monuments : null;
	if (!list) return [];
	if (data.size != null && Number(data.size) !== size) return [];
	const half = size / 2;
	const out = [];
	for (const entry of list) {
		if (!entry || typeof entry !== "object") continue;
		const kind = kindOf(entry.type);
		if (!kind) continue;
		const c = entry.coordinates;
		if (!c || typeof c !== "object") continue;
		const x = Number(c.x);
		const y = Number(c.y);
		if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
		out.push({ kind, label: labelFor(entry.type), x: x + half, y: y + half });
	}
	return out;
}

module.exports = { parseMonuments, kindOf, labelFor, KINDS };
