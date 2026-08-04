// The smart-device half of the in-game command surface: !t / !toggle /
// !toggleh / !add / !remove / !devices, and the device GROUPS built on top of
// them (!newgroup / !gadd / !gremove / !gdelete / !groups / !togglegroup).
//
// Mixed into RustPlusBot.prototype rather than living on the class, because
// every one of these is a leaf command: it reads the backend registry, talks to
// the Rust+ socket and answers in team chat, and nothing else in the bot calls
// it. Splitting them out is what keeps RustPlusBot itself about the CONNECTION.
//
// The registry (deviceId -> name) and the groups both live on the backend bot
// doc; the node holds no durable copy, so every one of these round-trips and
// only announces what actually persisted. `undefined` from a botManager read
// means the backend was unreachable — never "empty" — and the commands say so
// rather than reporting a device or group that still exists.

const { stripQuotes, findDeviceByName, classifyDeviceAdd } = require("./deviceAdd.js");
const {
	findGroupByName,
	classifyGroupCreate,
	classifyGroupAdd,
	classifyGroupRemove,
	classifyGroupDelete,
	classifyGroupToggle,
	classifyGroupSet,
} = require("./deviceGroups.js");

// How long an id-less `!add <name>` may still claim the last paired entity.
// The pair -> name flow is seconds apart; half a day later the user means a
// different device and silently grabbing a forgotten id is the wrong answer.
const PAIRING_FRESH_MS = 10 * 60 * 1000;

module.exports = {
	toggleHDeviceDirect(args) {
		const parts = args.split(/\s+/).filter(Boolean);
		if (parts.length === 0) {
			this.sendTeamMessage("Wrong syntax! Use !toggleh [deviceid]");
			return;
		}
		const id = stripQuotes(parts[0]);

		this.rustplus.getEntityInfo(id, (message) => {
			const response = (message && message.response) || {};
			if (response.error && response.error.error === "not_found") {
				this.sendTeamMessage("No device with id " + id + " on this server.");
				return;
			}
			if (!response.entityInfo) {
				this.sendTeamMessage("Couldn't reach device " + id + ", try again.");
				return;
			}

			// proto3 omits false, so an off switch answers without payload.value.
			const isOn =
				!!response.entityInfo.payload &&
				response.entityInfo.payload.value === true;
			this.rustplus.setEntityValue(id, !isOn, (res) => {
				const err = res && res.response && res.response.error;
				if (err) {
					this.sendTeamMessage(
						"Couldn't switch " + id + ": " + err.error,
					);
				}
			});
		});
	},

	// !add <name> [id] (long form !adddevice) — register a paired device under a
	// team-chosen name.
	// The id is optional: without one, the most recent pairing is used (pair the
	// device, then just name it). The id must exist on the server right now, and a
	// name can never point at two ids: re-using a taken name requires !remove first
	// (the pairing/wipe lifecycle depends on the map staying clean). Re-adding a
	// stored id renames it.
	async addDevice(args) {
		const parts = (args || "").split(/\s+/).filter(Boolean);
		if (parts.length < 1) {
			this.sendTeamMessage(
				"Wrong syntax! Use !add [name] right after pairing, or !add [name] [id]",
			);
			return;
		}
		const name = stripQuotes(parts[0]);
		let id;
		if (parts.length >= 2) {
			id = stripQuotes(parts[1]);
		} else if (this.lastPairedId != null) {
			// A pending pairing only counts while it's recent. Older than the
			// window it's as good as gone — the user who paired it walked away,
			// and silently naming THAT id now would be a surprise.
			const age = Date.now() - this.lastPairedAt;
			if (age > PAIRING_FRESH_MS) {
				this.lastPairedId = null;
				this.sendTeamMessage(
					"The last pairing was " +
						Math.round(age / 60000) +
						"m ago - too old to trust. Pair the device again, or use !add [name] [id]",
				);
				return;
			}
			id = this.lastPairedId;
		} else {
			// Covers never-paired AND already-consumed: a successful !add clears
			// the pending id, so a second id-less !add lands here on purpose.
			this.sendTeamMessage(
				"No new pairing to add. Pair a device in-game, then !add [name] - or use !add [name] [id]",
			);
			return;
		}

		let devices;
		try {
			devices = await this.botManager.getDevices(this.botId);
		} catch (err) {
			devices = null;
		}

		const verdict = classifyDeviceAdd(devices, name, id);
		if (verdict.kind === "invalid-id") {
			this.sendTeamMessage(
				"Device id must be a number - it's in the pairing message.",
			);
			return;
		}
		if (verdict.kind === "conflict") {
			this.sendTeamMessage(
				'A device named "' +
					verdict.existingName +
					'" already exists (id ' +
					verdict.existingId +
					"). Use !remove " +
					verdict.existingName +
					" first to reuse the name.",
			);
			return;
		}
		if (verdict.kind === "unchanged") {
			this.sendTeamMessage('"' + name + '" is already saved with id ' + id + ".");
			return;
		}

		// Catch typos/dead ids at add time: the server itself must know the entity.
		const { notFound } = await this.entityInfoOnce(id);
		if (notFound) {
			this.sendTeamMessage(
				"No device with id " +
					id +
					" exists on this server - check the pairing message.",
			);
			return;
		}

		const saved = await this.botManager.addDevice(this.botId, name, id);
		if (!saved) {
			this.sendTeamMessage("Couldn't save the device right now, try again.");
			return;
		}
		// The pending pairing is consumed by the !add that saved it (explicit-id
		// or defaulted — same device either way). A second id-less !add then
		// answers "no new pairing" instead of silently renaming this one.
		if (this.lastPairedId != null && String(this.lastPairedId) === String(id)) {
			this.lastPairedId = null;
		}
		this.noteDevicesChanged(); // new row on the web panel within a push
		this.sendTeamMessage(
			verdict.kind === "rename"
				? 'Renamed device ' + id + ': "' + verdict.oldName + '" is now "' + name + '".'
				: 'Added "' + name + '" (id ' + id + ").",
		);
	},

	// !remove <name> — drop a stored device, e.g. to reuse its name or after it was
	// replaced in-game (a replacement always pairs under a NEW id).
	async removeDeviceByName(args) {
		const name = stripQuotes((args || "").trim());
		if (!name) {
			this.sendTeamMessage("Wrong syntax! Use !remove [devicename]");
			return;
		}

		let devices;
		try {
			devices = await this.botManager.getDevices(this.botId);
		} catch (err) {
			devices = null;
		}

		const found = findDeviceByName(devices, name);
		if (!found) {
			this.sendTeamMessage(
				'No device named "' + name + '". !devices lists what\'s saved.',
			);
			return;
		}

		const removed = await this.botManager.removeDevice(this.botId, found.id);
		if (!removed) {
			this.sendTeamMessage("Couldn't remove the device right now, try again.");
			return;
		}
		this.upkeepAlerted.delete(String(found.id));
		// The backend prunes this id out of whatever group held it, so the groups
		// map changed too — re-read it rather than publishing a stale membership.
		this.noteDevicesChanged();
		this.noteDeviceGroupsChanged();
		this.sendTeamMessage('Removed "' + found.name + '" (id ' + found.id + ").");
	},

	// --- Device groups: !newgroup / !gadd / !gremove / !gdelete / !groups,
	// toggled through !t|!toggle (or the explicit legacy !togglegroup) ---
	// A group toggles as ONE unit: it remembers its own on/off state, and
	// toggling SETS every member to the new state (never flips members
	// individually), so mixed switches converge instead of swapping.

	async fetchDeviceGroups() {
		try {
			return await this.botManager.getDeviceGroups(this.botId);
		} catch (err) {
			return undefined;
		}
	},

	// !newgroup <name>
	async createDeviceGroup(args) {
		const name = stripQuotes((args || "").trim().split(/\s+/)[0] || "");
		if (!name) {
			this.sendTeamMessage("Wrong syntax! Use !newgroup [groupname]");
			return;
		}
		const groups = await this.fetchDeviceGroups();
		if (groups === undefined) {
			this.sendTeamMessage("Couldn't load groups right now, try again.");
			return;
		}
		const verdict = classifyGroupCreate(groups, name);
		if (verdict.kind === "invalid-name") {
			this.sendTeamMessage(
				"Group names: letters/numbers/-/_ only, max 20 chars, no spaces.",
			);
			return;
		}
		if (verdict.kind === "exists") {
			this.sendTeamMessage(
				'Group "' + verdict.existingName + '" already exists. !gadd ' +
					verdict.existingName +
					" [devicename] to add switches.",
			);
			return;
		}
		const saved = await this.botManager.setDeviceGroups(this.botId, verdict.groups);
		if (!saved) {
			this.sendTeamMessage("Couldn't save the group right now, try again.");
			return;
		}
		this.noteDeviceGroupsChanged(verdict.groups);
		this.sendTeamMessage(
			'Created group "' + name + '". Add switches: !gadd ' + name + " [devicename]",
		);
	},

	// !gadd <group> <device> (long form !groupadd)
	async addDeviceToGroup(args) {
		const parts = (args || "").split(/\s+/).filter(Boolean);
		if (parts.length < 2) {
			this.sendTeamMessage("Wrong syntax! Use !gadd [groupname] [devicename]");
			return;
		}
		const groupQuery = stripQuotes(parts[0]);
		const deviceQuery = stripQuotes(parts[1]);
		const groups = await this.fetchDeviceGroups();
		let devices;
		try {
			devices = await this.botManager.getDevices(this.botId);
		} catch (err) {
			devices = undefined;
		}
		if (groups === undefined || devices === undefined) {
			this.sendTeamMessage("Couldn't load groups right now, try again.");
			return;
		}
		const verdict = classifyGroupAdd(groups, devices, groupQuery, deviceQuery);
		if (verdict.kind === "no-group") {
			this.sendTeamMessage(
				'No group named "' + groupQuery + '". Create it: !newgroup ' + groupQuery,
			);
			return;
		}
		if (verdict.kind === "no-device") {
			this.sendTeamMessage(
				'No device named "' + deviceQuery + '". !devices lists what\'s saved.',
			);
			return;
		}
		if (verdict.kind === "already") {
			this.sendTeamMessage(
				'"' + verdict.device.name + '" is already in group "' + verdict.groupName + '".',
			);
			return;
		}
		const saved = await this.botManager.setDeviceGroups(this.botId, verdict.groups);
		if (!saved) {
			this.sendTeamMessage("Couldn't save the group right now, try again.");
			return;
		}
		this.noteDeviceGroupsChanged(verdict.groups);
		// A device lives in exactly one group, so say so when this took it out
		// of another — otherwise the old group silently loses a member.
		this.sendTeamMessage(
			'Added "' +
				verdict.device.name +
				'" to group "' +
				verdict.groupName +
				'" (' +
				verdict.groups[verdict.groupName].devices.length +
				" devices)" +
				(verdict.movedFrom ? ' - moved out of "' + verdict.movedFrom + '".' : "."),
		);
	},

	// !gremove <group> <device> — take one device out of a group. The device
	// itself stays paired/saved.
	async removeDeviceFromGroup(args) {
		const parts = (args || "").split(/\s+/).filter(Boolean);
		if (parts.length < 2) {
			this.sendTeamMessage("Wrong syntax! Use !gremove [groupname] [devicename]");
			return;
		}
		const groupQuery = stripQuotes(parts[0]);
		const deviceQuery = stripQuotes(parts[1]);
		const groups = await this.fetchDeviceGroups();
		let devices;
		try {
			devices = await this.botManager.getDevices(this.botId);
		} catch (err) {
			devices = undefined;
		}
		if (groups === undefined || devices === undefined) {
			this.sendTeamMessage("Couldn't load groups right now, try again.");
			return;
		}
		const verdict = classifyGroupRemove(groups, devices, groupQuery, deviceQuery);
		if (verdict.kind === "no-group") {
			this.sendTeamMessage('No group named "' + groupQuery + '". !groups lists them.');
			return;
		}
		if (verdict.kind === "no-device") {
			this.sendTeamMessage(
				'No device named "' + deviceQuery + '". !devices lists what\'s saved.',
			);
			return;
		}
		if (verdict.kind === "not-member") {
			this.sendTeamMessage(
				'"' + verdict.device.name + '" is not in group "' + verdict.groupName + '".',
			);
			return;
		}
		const saved = await this.botManager.setDeviceGroups(this.botId, verdict.groups);
		if (!saved) {
			this.sendTeamMessage("Couldn't save the group right now, try again.");
			return;
		}
		this.noteDeviceGroupsChanged(verdict.groups);
		this.sendTeamMessage(
			'Removed "' +
				verdict.device.name +
				'" from group "' +
				verdict.groupName +
				'" (' +
				verdict.groups[verdict.groupName].devices.length +
				" devices left).",
		);
	},

	// !gdelete <group> — drop the whole group; its devices stay paired/saved.
	async deleteDeviceGroup(args) {
		const name = stripQuotes((args || "").trim().split(/\s+/)[0] || "");
		if (!name) {
			this.sendTeamMessage("Wrong syntax! Use !gdelete [groupname]");
			return;
		}
		const groups = await this.fetchDeviceGroups();
		if (groups === undefined) {
			this.sendTeamMessage("Couldn't load groups right now, try again.");
			return;
		}
		const verdict = classifyGroupDelete(groups, name);
		if (verdict.kind === "no-group") {
			this.sendTeamMessage('No group named "' + name + '". !groups lists them.');
			return;
		}
		const saved = await this.botManager.setDeviceGroups(this.botId, verdict.groups);
		if (!saved) {
			this.sendTeamMessage("Couldn't save the change right now, try again.");
			return;
		}
		this.noteDeviceGroupsChanged(verdict.groups);
		this.sendTeamMessage(
			'Deleted group "' +
				verdict.groupName +
				'" - its ' +
				verdict.memberCount +
				" devices stay saved.",
		);
	},

	// !t / !toggle <name> — ONE toggle for devices and groups: whatever the name
	// resolves to gets flipped. On a name that is both, the device wins (that's
	// what plain !toggle always meant); !togglegroup still addresses the group
	// explicitly for that corner.
	async toggleAny(args) {
		const query = stripQuotes((args || "").trim().split(/\s+/)[0] || "");
		if (!query) {
			this.sendTeamMessage("Wrong syntax! Use !t [device or group]");
			return;
		}
		let devices;
		try {
			devices = await this.botManager.getDevices(this.botId);
		} catch (err) {
			devices = null;
		}
		if (findDeviceByName(devices, query)) return this.toggleDevice(query);
		const groups = await this.fetchDeviceGroups();
		if (findGroupByName(groups, query)) return this.toggleDeviceGroup(query);
		if (devices == null && groups === undefined) {
			this.sendTeamMessage("Couldn't load devices right now, try again.");
			return;
		}
		this.sendTeamMessage(
			'No device or group named "' + query + '". !devices and !groups list what exists.',
		);
	},

	// !togglegroup <group> — flip the group's own state, then SET every member.
	async toggleDeviceGroup(args) {
		const groupQuery = stripQuotes((args || "").trim().split(/\s+/)[0] || "");
		if (!groupQuery) {
			this.sendTeamMessage("Wrong syntax! Use !togglegroup [groupname]");
			return;
		}
		const groups = await this.fetchDeviceGroups();
		if (groups === undefined) {
			this.sendTeamMessage("Couldn't load groups right now, try again.");
			return;
		}
		const verdict = classifyGroupToggle(groups, groupQuery);
		if (verdict.kind === "no-group") {
			this.sendTeamMessage(
				'No group named "' + groupQuery + '". !groups lists them.',
			);
			return;
		}
		if (verdict.kind === "empty") {
			this.sendTeamMessage(
				'Group "' + verdict.groupName + '" has no devices yet. !gadd ' +
					verdict.groupName +
					" [devicename]",
			);
			return;
		}
		// Persist the group's state FIRST — it's the group's own switch and must
		// flip even if some members are unreachable right now.
		const saved = await this.botManager.setDeviceGroups(this.botId, verdict.groups);
		if (!saved) {
			this.sendTeamMessage("Couldn't save the group state right now, try again.");
			return;
		}
		// The group's own switch flipped: publish it (and the members' new value)
		// so the web panel doesn't sit a minute behind an in-game !t.
		this.noteDeviceGroupsChanged(verdict.groups);
		const results = await Promise.all(
			verdict.members.map(async (id) => {
				const resp = await this.rpRequest((cb) =>
					this.rustplus.setEntityValue(id, verdict.newState, cb),
				);
				const err = resp && resp.response && resp.response.error;
				const ok = !!resp && !err;
				if (ok) this.noteDeviceValue(id, verdict.newState);
				return ok;
			}),
		);
		const okCount = results.filter(Boolean).length;
		const failed = results.length - okCount;
		this.sendTeamMessage(
			'Group "' +
				verdict.groupName +
				'" is now ' +
				(verdict.newState ? "ON" : "OFF") +
				" - " +
				okCount +
				" set" +
				(failed > 0 ? ", " + failed + " unreachable" : "") +
				".",
		);
	},

	// !groups — list all groups with their state and size.
	async listDeviceGroups() {
		const groups = await this.fetchDeviceGroups();
		if (groups === undefined) {
			this.sendTeamMessage("Couldn't load groups right now, try again.");
			return;
		}
		const entries = Object.entries(groups || {});
		if (entries.length === 0) {
			this.sendTeamMessage("No groups yet. Create one: !newgroup [groupname]");
			return;
		}
		this.sendTeamMessage(
			"Groups: " +
				entries
					.map(
						([name, g]) =>
							name +
							" [" +
							(g && g.on ? "ON" : "OFF") +
							", " +
							((g && g.devices) || []).length +
							"]",
					)
					.join(", "),
		);
	},

	// !devices — list everything saved for this bot.
	async listDevices() {
		let devices;
		try {
			devices = await this.botManager.getDevices(this.botId);
		} catch (err) {
			devices = null;
		}
		const entries = devices ? Object.entries(devices) : [];
		if (entries.length === 0) {
			this.sendTeamMessage(
				"No devices saved. Pair one in-game, then !add [name].",
			);
			return;
		}
		this.sendTeamMessage(
			"Devices: " + entries.map(([id, name]) => name + " (" + id + ")").join(", "),
		);
	},

	toggleDevice(args) {
		const parts = (args || "").split(/\s+/).filter(Boolean);
		if (parts.length === 0) {
			this.sendTeamMessage("Wrong syntax! Use !toggle [devicename]");
			return;
		}
		const query = stripQuotes(parts[0]);

		this.botManager
			.getDevices(this.botId)
			.then((devices) => {
				const found = findDeviceByName(devices, query);
				if (!found) {
					this.sendTeamMessage(
						'No device named "' + query + '". !devices lists what\'s saved.',
					);
					return;
				}

				this.rustplus.getEntityInfo(found.id, (message) => {
					const response = (message && message.response) || {};
					if (response.error && response.error.error === "not_found") {
						// Destroyed/picked up — a replacement pairs under a new id, so the
						// stored entry is dead; drop it right away instead of waiting for
						// the 10-min maintenance pass.
						this.botManager
							.removeDevice(this.botId, found.id)
							.then((removed) => {
								if (removed) this.upkeepAlerted.delete(String(found.id));
								this.sendTeamMessage(
									'"' +
										found.name +
										'" no longer exists in game' +
										(removed ? " - removed it from the list" : "") +
										". Pair the replacement and !add it again.",
								);
							});
						return;
					}
					if (!response.entityInfo) {
						this.sendTeamMessage(
							'Couldn\'t reach "' + found.name + '", try again.',
						);
						return;
					}

					// proto3 omits false, so an off switch answers without payload.value.
					const isOn =
						!!response.entityInfo.payload &&
						response.entityInfo.payload.value === true;
					this.rustplus.setEntityValue(found.id, !isOn, (res) => {
						const err = res && res.response && res.response.error;
						if (err) {
							this.sendTeamMessage(
								'Couldn\'t switch "' + found.name + '": ' + err.error,
							);
							return;
						}
						this.noteDeviceValue(found.id, !isOn);
						this.sendTeamMessage(
							found.name + " is now turned " + (isOn ? "off" : "on"),
						);
					});
				});
			})
			.catch(() => {
				this.sendTeamMessage("Device lookup failed, try again.");
			});
	},

	// Terminal teardown. After this the bot must hold NOTHING live: no socket, no
	// interval, no pending retry, no poll. Anything left behind is a zombie that keeps
	// waking up, keeps a dead bot's whole object graph in memory, and (if it ever
	// reached the network again) would double up on whatever the replacement instance
	// is doing. `stopped` goes first so any callback already queued this tick bails out.
};

module.exports.PAIRING_FRESH_MS = PAIRING_FRESH_MS;
