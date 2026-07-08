// Pure guards for the device registry (!adddevice / !remove / !toggle).
// `devices` is the backend's { deviceId -> deviceName } map for one bot.

// Users copy the usage strings literally, so quoted args ('!adddevice "tc" "123"')
// arrive with the quotes still on the tokens — strip them before matching/storing.
function stripQuotes(s) {
	return String(s == null ? "" : s).replace(/^["']+|["']+$/g, "");
}

// Find a stored device by display name: exact match wins, then the first
// case-insensitive match. Returns { id, name } or null.
function findDeviceByName(devices, name) {
	const entries = Object.entries(devices || {});
	const exact = entries.find(([, n]) => String(n) === name);
	if (exact) return { id: exact[0], name: exact[1] };
	const lower = String(name).toLowerCase();
	const ci = entries.find(([, n]) => String(n).toLowerCase() === lower);
	return ci ? { id: ci[0], name: ci[1] } : null;
}

// Decide what `!adddevice <name> <id>` should do:
//   invalid-id — id isn't a plain positive integer
//   conflict   — the name already points at a DIFFERENT id (must !remove first;
//                names are unique case-insensitively so !toggle stays unambiguous)
//   unchanged  — exactly this name+id pair is already stored
//   rename     — the id is already stored under another name -> overwrite renames
//   new        — fresh entry
function classifyDeviceAdd(devices, name, id) {
	if (!/^\d+$/.test(String(id))) return { kind: "invalid-id" };
	const map = devices || {};
	const sameName = findDeviceByName(map, name);
	if (sameName && sameName.id !== String(id)) {
		return { kind: "conflict", existingId: sameName.id, existingName: sameName.name };
	}
	const oldName = map[id];
	if (oldName != null) {
		return oldName === name ? { kind: "unchanged" } : { kind: "rename", oldName };
	}
	return { kind: "new" };
}

module.exports = { stripQuotes, findDeviceByName, classifyDeviceAdd };
