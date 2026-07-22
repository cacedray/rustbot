// Pure guards for device groups (!newgroup / !gadd / !gremove / !gdelete /
// group toggling via !t|!toggle).
// `groups` is the backend's { groupName -> { devices: [deviceId], on: bool } }
// map for one bot. The GROUP owns the on/off state: toggling flips the group
// and SETS every member to the new state — members are never flipped
// individually, so a group always converges even if switches disagree.

const { findDeviceByName } = require("./deviceAdd.js");

// Single chat token, safe length. Quotes are stripped by the callers.
const GROUP_NAME_RE = /^[A-Za-z0-9_-]{1,20}$/;

// Exact match wins, then first case-insensitive — mirrors findDeviceByName.
function findGroupByName(groups, name) {
	const entries = Object.entries(groups || {});
	const exact = entries.find(([n]) => n === name);
	if (exact) return { name: exact[0], group: exact[1] };
	const lower = String(name).toLowerCase();
	const ci = entries.find(([n]) => n.toLowerCase() === lower);
	return ci ? { name: ci[0], group: ci[1] } : null;
}

// !newgroup <name>
//   invalid-name — not a single simple token
//   exists       — name already taken (case-insensitive)
//   ok           — `groups` extended with an empty, OFF group
function classifyGroupCreate(groups, name) {
	if (!GROUP_NAME_RE.test(String(name))) return { kind: "invalid-name" };
	const existing = findGroupByName(groups, name);
	if (existing) return { kind: "exists", existingName: existing.name };
	return {
		kind: "ok",
		groups: { ...(groups || {}), [name]: { devices: [], on: false } },
	};
}

// !groupadd <group> <device>
//   no-group / no-device — nothing matched (caller hints the create/list cmds)
//   already              — device is already a member
//   ok                   — updated `groups` + resolved names for the reply
function classifyGroupAdd(groups, devices, groupQuery, deviceQuery) {
	const found = findGroupByName(groups, groupQuery);
	if (!found) return { kind: "no-group" };
	const device = findDeviceByName(devices, deviceQuery);
	if (!device) return { kind: "no-device" };
	const members = (found.group && found.group.devices) || [];
	if (members.includes(String(device.id))) {
		return { kind: "already", groupName: found.name, device };
	}
	// A device belongs to exactly ONE group: adding it here takes it out of
	// wherever it was. Membership in N groups made "which group's state applies
	// to this switch?" unanswerable, and the dashboard would list the same
	// device under every group that claimed it.
	const updated = { ...(groups || {}) };
	let movedFrom = null;
	for (const [name, g] of Object.entries(updated)) {
		const ids = (g && g.devices) || [];
		if (name !== found.name && ids.includes(String(device.id))) {
			movedFrom = name;
			updated[name] = {
				devices: ids.filter((id) => id !== String(device.id)),
				on: !!(g && g.on),
			};
		}
	}
	updated[found.name] = {
		devices: [...members, String(device.id)],
		on: !!(found.group && found.group.on),
	};
	return { kind: "ok", groups: updated, groupName: found.name, device, movedFrom };
}

// Repair for group maps written before the one-group rule: keep each device in
// the FIRST group that claims it. Read-side only — nothing rewrites stored
// groups behind the user's back; !gadd is what actually settles it.
function dedupeMembership(groups) {
	const seen = new Set();
	const out = {};
	for (const [name, g] of Object.entries(groups || {})) {
		const devices = [];
		for (const id of (g && g.devices) || []) {
			const key = String(id);
			if (seen.has(key)) continue;
			seen.add(key);
			devices.push(key);
		}
		out[name] = { devices, on: !!(g && g.on) };
	}
	return out;
}

// !gremove <group> <device>
//   no-group / no-device — nothing matched
//   not-member           — device exists but isn't in this group
//   ok                   — updated `groups` + resolved names for the reply
function classifyGroupRemove(groups, devices, groupQuery, deviceQuery) {
	const found = findGroupByName(groups, groupQuery);
	if (!found) return { kind: "no-group" };
	const device = findDeviceByName(devices, deviceQuery);
	if (!device) return { kind: "no-device" };
	const members = (found.group && found.group.devices) || [];
	if (!members.includes(String(device.id))) {
		return { kind: "not-member", groupName: found.name, device };
	}
	const updated = {
		...(groups || {}),
		[found.name]: {
			devices: members.filter((id) => id !== String(device.id)),
			on: !!(found.group && found.group.on),
		},
	};
	return { kind: "ok", groups: updated, groupName: found.name, device };
}

// !gdelete <group> — drop the whole group. Member devices stay paired/saved;
// only the grouping goes away.
//   no-group — nothing matched
//   ok       — group removed from `groups`
function classifyGroupDelete(groups, groupQuery) {
	const found = findGroupByName(groups, groupQuery);
	if (!found) return { kind: "no-group" };
	const updated = { ...(groups || {}) };
	delete updated[found.name];
	return {
		kind: "ok",
		groups: updated,
		groupName: found.name,
		memberCount: ((found.group && found.group.devices) || []).length,
	};
}

// Toggling a group (via !t/!toggle, or the legacy !togglegroup)
//   no-group — nothing matched
//   empty    — group has no members yet
//   ok       — group state flipped in `groups`; `newState` is what every
//              member must now be SET to
function classifyGroupToggle(groups, groupQuery) {
	const found = findGroupByName(groups, groupQuery);
	if (!found) return { kind: "no-group" };
	return classifyGroupSet(groups, groupQuery, !(found.group && found.group.on));
}

// Same as the toggle, but for an EXPLICIT target state. The dashboard sends the
// state it wants (the user clicked a switch that draws the current state), not
// "flip" — a flip would invert a stale reading if a snapshot push and the click
// crossed paths, turning the group off when the user asked for on.
function classifyGroupSet(groups, groupQuery, value) {
	const found = findGroupByName(groups, groupQuery);
	if (!found) return { kind: "no-group" };
	const members = (found.group && found.group.devices) || [];
	if (members.length === 0) return { kind: "empty", groupName: found.name };
	const newState = !!value;
	const updated = {
		...(groups || {}),
		[found.name]: { devices: members, on: newState },
	};
	return { kind: "ok", groups: updated, groupName: found.name, newState, members };
}

module.exports = {
	findGroupByName,
	classifyGroupCreate,
	classifyGroupAdd,
	classifyGroupRemove,
	classifyGroupDelete,
	classifyGroupToggle,
	classifyGroupSet,
	dedupeMembership,
};
