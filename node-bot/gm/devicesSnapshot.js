// Pure device rows for the admin panel's per-bot devices table
// (GET /bots/devices, proxied by the backend as /admin/bots/:id/devices).
// Built from the same lazy scan the live dashboard uses (bot.deviceStates) plus
// the groups cache — no Rust+ traffic of its own.

const { dedupeMembership } = require("../rustplus/deviceGroups.js");

const KIND_BY_TYPE = {
	1: "switch", // Smart Switch
	2: "alarm", // Smart Alarm
	3: "monitor", // Storage Monitor (incl. TC upkeep monitors)
};

// A scan row's admin-facing state. Switches report their live value; alarms
// answer at all = armed (a triggered alarm still answers); monitors just exist.
// A row without a payload answered nothing readable — "unknown", never guessed.
function stateOf(kind, payload) {
	if (kind === "switch") {
		if (!payload) return "unknown";
		return payload.value ? "on" : "off";
	}
	if (kind === "alarm") return payload ? "armed" : "unknown";
	if (kind === "monitor") return payload ? "ok" : "unknown";
	return "unknown";
}

// null = no scan has landed yet (the read itself kicks one; the next poll fills
// in). Destroyed devices (notFound) are dropped — deviceMaintenance is about to
// remove them anyway, and a row for a device that no longer exists only misleads.
function deviceRows(deviceStates, deviceGroupsCache) {
	if (!deviceStates) return null;
	const groups = deviceGroupsCache ? dedupeMembership(deviceGroupsCache) : {};
	const groupOf = (id) => {
		for (const [name, g] of Object.entries(groups)) {
			if (((g && g.devices) || []).some((d) => String(d) === String(id))) return name;
		}
		return null;
	};
	return deviceStates
		.filter((d) => d && !d.notFound)
		.map((d) => {
			const kind = KIND_BY_TYPE[d.type] || "device";
			return {
				id: String(d.id),
				name: d.name,
				kind,
				group: groupOf(d.id),
				state: stateOf(kind, d.payload),
			};
		});
}

function groupCount(deviceGroupsCache) {
	if (!deviceGroupsCache) return null;
	return Object.keys(dedupeMembership(deviceGroupsCache)).length;
}

module.exports = { deviceRows, groupCount };
