// Tool Cupboard / upkeep logic for !upkeep + the upkeep-alert poll.
//
// A storage monitor paired on a Tool Cupboard reports, via getEntityInfo, an
// AppEntityPayload (confirmed against the live rustplus.proto):
//   value(bool)  items[]{itemId,quantity,itemIsBlueprint}  capacity(int32)
//   hasProtection(bool)  protectionExpiry(uint32, unix seconds upkeep runs out)
// A TC monitor has hasProtection=true + a protectionExpiry; a plain box monitor has
// hasProtection=false. These pure helpers do the threshold/format logic so it can be
// unit-tested; the entity reads themselves are in-game-only (see RustPlusBot).

const { formatDuration } = require("./timeFormat.js");

function nowSeconds() {
	return Math.floor(Date.now() / 1000);
}

// Is this payload a Tool Cupboard (has upkeep protection)?
function isToolCupboard(payload) {
	return !!(payload && payload.hasProtection === true);
}

// Seconds of upkeep left (>= 0). 0 = expired / unprotected / unknown.
function upkeepSecondsLeft(payload, now = nowSeconds()) {
	if (!payload || !payload.protectionExpiry) return 0;
	return Math.max(0, Number(payload.protectionExpiry) - now);
}

// The four upkeep materials, in build-tier order (ids from rustItems.json).
// TC stock listings show ONLY these — a TC also holds tools/keys/etc., and
// enumerating those in every upkeep line is noise nobody asked for.
const UPKEEP_MATERIAL_ORDER = [
	-151838493, // Wood
	-2099697608, // Stones
	69511070, // Metal Fragments
	317398316, // High Quality Metal
];
const UPKEEP_MATERIAL_IDS = new Set(UPKEEP_MATERIAL_ORDER);

// One team-chat line for a TC: time left + non-empty upkeep-material stock.
// `itemName(id)` resolves item ids to display names (injected so this stays
// pure); falls back to the raw id. The payload lists SLOTS, so quantities are
// summed per item first — two stacks of 1000 frags read "Metal Fragments 2000",
// not "Metal Fragments 1000, Metal Fragments 1000". Materials print in
// build-tier order (wood, stone, frags, HQM) regardless of slot layout.
function upkeepMessage(payload, itemName, now = nowSeconds()) {
	const left = upkeepSecondsLeft(payload, now);
	const time = left > 0 ? formatDuration(left * 1000) + " left" : "EXPIRED";
	const totals = new Map(); // itemId -> summed quantity (upkeep materials only)
	for (const i of (payload && payload.items) || []) {
		if (!i || !(Number(i.quantity) > 0)) continue;
		const id = Number(i.itemId);
		if (!UPKEEP_MATERIAL_IDS.has(id)) continue; // tools etc. — not upkeep
		totals.set(id, (totals.get(id) || 0) + Number(i.quantity));
	}
	const stock = UPKEEP_MATERIAL_ORDER.filter((id) => totals.has(id))
		.map((id) => (itemName ? itemName(id) : id) + " " + totals.get(id))
		.join(", ");
	return "Upkeep: " + time + (stock ? " | " + stock : "");
}

// Hours-only compact duration for the !upkeep overview: "3hr10min",
// "30hr05min" (hours never roll over into days), "42min" under an hour,
// "EXPIRED" at zero. Minutes are zero-padded so the columns line up when
// several TCs print together.
function upkeepHoursCompact(secondsLeft) {
	const s = Math.max(0, Math.floor(Number(secondsLeft) || 0));
	if (s === 0) return "EXPIRED";
	const hrs = Math.floor(s / 3600);
	const mins = Math.floor((s % 3600) / 60);
	if (hrs === 0) return Math.max(mins, 1) + "min"; // never "0min" while alive
	return hrs + "hr" + String(mins).padStart(2, "0") + "min";
}

// The !upkeep (no args) overview: "main - 3hr10min, outer1 - 10hr05min".
// Returns LINES, not one string — Rust chat truncates around 128 chars, so the
// list splits at maxLen and a long TC roster goes out as several messages
// instead of a silently cut one.
function upkeepSummaryLines(tcs, now = nowSeconds(), maxLen = 120) {
	const entries = (tcs || []).map(
		(tc) => tc.name + " - " + upkeepHoursCompact(upkeepSecondsLeft(tc.payload, now)),
	);
	const lines = [];
	let line = "";
	for (const e of entries) {
		if (!line) line = e;
		else if (line.length + 2 + e.length <= maxLen) line += ", " + e;
		else {
			lines.push(line);
			line = e;
		}
	}
	if (line) lines.push(line);
	return lines;
}

// Per-poll alert diff, two tiers per TC:
//   "low"     — upkeep dropped to/below the threshold (1h in RustPlusBot)
//   "expired" — upkeep ran OUT: the base is decaying right now
// Each tier fires ONCE; a TC re-arms fully once it climbs back above the
// threshold, and an expired TC that gets a small top-up (back under the
// threshold but > 0) fires "low" again — that's a meaningful state change.
//
// State container: Map<id, "low"|"expired">. A legacy Set (the pre-escalation
// shape, still what RustPlusBot seeds with) is accepted and read as all-"low".
//
// Edge cases handled deliberately:
//   * payload null (entity-info timeout) -> keep the previous state untouched;
//     lag must neither alert nor re-arm anything.
//   * A decayed TC might report hasProtection=false instead of an expiry in the
//     past — if an id we were tracking as low/expired stops looking like a TC
//     while still answering, that IS the expiry.
//   monitors: [{ id, name, payload }]
//   -> { alerts: [{ id, name, payload, tier, message }], nextAlerted: Map }
function diffUpkeepAlerts(monitors, thresholdSecs, alerted, itemName, now = nowSeconds()) {
	const prev =
		alerted instanceof Map
			? alerted
			: new Map([...(alerted instanceof Set ? alerted : [])].map((id) => [String(id), "low"]));
	const next = new Map();
	const alerts = [];
	for (const m of monitors || []) {
		if (!m) continue;
		const key = String(m.id);
		const before = prev.get(key);

		if (!m.payload) {
			// Timeout/no answer: carry the state forward silently.
			if (before) next.set(key, before);
			continue;
		}

		let tier = null;
		if (isToolCupboard(m.payload)) {
			const left = upkeepSecondsLeft(m.payload, now);
			if (left === 0) tier = "expired";
			else if (left <= thresholdSecs) tier = "low";
		} else if (before) {
			// Previously a low/expired TC, still answering but no longer reporting
			// protection -> it decayed out.
			tier = "expired";
		}

		if (!tier) continue; // healthy (or never a TC) -> drops out -> re-arms
		next.set(key, tier);
		if (before !== tier) {
			alerts.push({
				id: m.id,
				name: m.name,
				payload: m.payload,
				tier,
				message: upkeepMessage(m.payload, itemName, now),
			});
		}
	}
	return { alerts, nextAlerted: next };
}

// A Tool Cupboard is 24 resource slots (4 rows x 6) PLUS 5 tool slots, so the
// payload reports capacity 29 for the pair. Items carry no slot index, so which
// half a stack sits in is only knowable from the item itself — a stack of an
// upkeep material is in the resource grid, a hammer is not.
//
// Only the resource half means anything for upkeep: "23/24" is how full the
// cupboard is, and the hammer and building plan in the tool row must not push
// that number around.
const TC_TOOL_SLOTS = 5;

function upkeepSlots(payload) {
	const capacity = Number(payload && payload.capacity) || 0;
	if (capacity <= TC_TOOL_SLOTS) return null; // no/odd capacity -> no bar
	let used = 0;
	for (const i of (payload && payload.items) || []) {
		if (!i || !(Number(i.quantity) > 0)) continue;
		if (UPKEEP_MATERIAL_IDS.has(Number(i.itemId))) used++;
	}
	return { used, capacity: capacity - TC_TOOL_SLOTS };
}

// Which of the four upkeep materials the TC holds NONE of, in build-tier order.
//
// When a base is decaying this is what's blocking it: Rust stops protecting as
// soon as a REQUIRED material runs out, so anything still in stock is by
// definition not the problem — the blocker is always among the empties.
//
// It can over-report, and nothing in the payload can fix that: a pure stone
// base needs no HQM, so its forever-empty HQM slot lists here alongside the
// stone that actually stopped it. The payload carries stock and an expiry, never
// the base's composition. Narrowing it to materials the base actually consumes
// needs consumption sampled across scans, which is a different feature.
function emptyUpkeepMaterials(payload) {
	const stocked = new Set();
	for (const i of (payload && payload.items) || []) {
		if (!i || !(Number(i.quantity) > 0)) continue;
		const id = Number(i.itemId);
		if (UPKEEP_MATERIAL_IDS.has(id)) stocked.add(id);
	}
	return UPKEEP_MATERIAL_ORDER.filter((id) => !stocked.has(id));
}

// The decaying-alert tail: "TC is empty" when nothing at all is left, else
// "out of Stones, High Quality Metal". Empty string when the TC somehow holds
// all four (nothing useful to name) — the caller keeps its plain wording.
function missingUpkeepText(payload, itemName) {
	const missing = emptyUpkeepMaterials(payload);
	if (missing.length === 0) return "";
	if (missing.length === UPKEEP_MATERIAL_ORDER.length) return "TC is empty";
	return "out of " + missing.map((id) => (itemName ? itemName(id) : id)).join(", ");
}

module.exports = {
	isToolCupboard,
	upkeepSecondsLeft,
	upkeepMessage,
	upkeepHoursCompact,
	upkeepSummaryLines,
	diffUpkeepAlerts,
	emptyUpkeepMaterials,
	missingUpkeepText,
	upkeepSlots,
	UPKEEP_MATERIAL_ORDER,
	TC_TOOL_SLOTS,
};
