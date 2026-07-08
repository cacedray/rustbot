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

// One team-chat line for a TC: time left + non-empty stock. `itemName(id)` resolves
// item ids to display names (injected so this stays pure); falls back to the raw id.
// The payload lists SLOTS, so quantities are summed per item first — two stacks of
// 1000 frags read "Metal Fragments 2000", not "Metal Fragments 1000, Metal
// Fragments 1000". First-seen slot order is kept.
function upkeepMessage(payload, itemName, now = nowSeconds()) {
	const left = upkeepSecondsLeft(payload, now);
	const time = left > 0 ? formatDuration(left * 1000) + " left" : "EXPIRED";
	const totals = new Map(); // itemId -> summed quantity
	for (const i of (payload && payload.items) || []) {
		if (!i || !(Number(i.quantity) > 0)) continue;
		totals.set(i.itemId, (totals.get(i.itemId) || 0) + Number(i.quantity));
	}
	const stock = [...totals]
		.map(([id, qty]) => (itemName ? itemName(id) : id) + " " + qty)
		.join(", ");
	return "Upkeep: " + time + (stock ? " | " + stock : "");
}

// Per-poll alert diff, two tiers per TC:
//   "low"     — upkeep dropped to/below the threshold (default 24h)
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

module.exports = {
	isToolCupboard,
	upkeepSecondsLeft,
	upkeepMessage,
	diffUpkeepAlerts,
};
