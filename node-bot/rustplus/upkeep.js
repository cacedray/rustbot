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
function upkeepMessage(payload, itemName, now = nowSeconds()) {
	const left = upkeepSecondsLeft(payload, now);
	const time = left > 0 ? formatDuration(left * 1000) + " left" : "EXPIRED";
	const stock = ((payload && payload.items) || [])
		.filter((i) => i && Number(i.quantity) > 0)
		.map((i) => (itemName ? itemName(i.itemId) : i.itemId) + " " + i.quantity)
		.join(", ");
	return "Upkeep: " + time + (stock ? " | " + stock : "");
}

// Per-poll alert diff (mirrors vendingWatch): given the current TC monitors and the set
// of monitor ids already alerted, return the monitors that just crossed to/below the
// threshold and the next alerted-set. A monitor re-arms (can alert again) once it climbs
// back above the threshold (e.g. after the TC is refilled).
//   monitors: [{ id, name, payload }]
//   -> { alerts: [{ id, name, payload, message }], nextAlerted: Set<string> }
function diffUpkeepAlerts(monitors, thresholdSecs, alerted, itemName, now = nowSeconds()) {
	const next = new Set();
	const alerts = [];
	const seen = alerted instanceof Set ? alerted : new Set();
	for (const m of monitors || []) {
		if (!m || !isToolCupboard(m.payload)) continue;
		const key = String(m.id);
		const below = upkeepSecondsLeft(m.payload, now) <= thresholdSecs;
		if (!below) continue; // above threshold -> drops out of next -> re-arms
		next.add(key);
		if (!seen.has(key)) {
			alerts.push({
				id: m.id,
				name: m.name,
				payload: m.payload,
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
