// The 10-minute device pass and the !upkeep command that shares its scan.
//
// Mixed into RustPlusBot.prototype. Two jobs, one entity scan:
//   * destroyed-device removal — a monitor that answers "not_found" was picked
//     up or blown up, so it leaves the registry rather than failing forever;
//   * upkeep alerts — a TC about to decay is the one device event worth waking
//     a team for, and the threshold is deliberately tight (see below).
//
// Every read here costs the GAME SERVER's per-player token bucket, which is why
// the scan is shared with the dashboard's lazy refresh (sharedDeviceScan) and
// why a timeout never deletes anything: lag must not look like destruction.

const {
	isToolCupboard,
	upkeepMessage,
	upkeepSummaryLines,
	diffUpkeepAlerts,
	missingUpkeepText,
} = require("./upkeep.js");
const { stripQuotes, findDeviceByName } = require("./deviceAdd.js");
const { DASHBOARD_DEVICES_MS } = require("./dashboardState.js");

const UPKEEP_THRESHOLD_SECS = 60 * 60; // 1h
const DEVICE_MAINTENANCE_MS = 10 * 60 * 1000; // 10 min

module.exports = {
	// --- Device maintenance: wipe purge, destroyed-device removal, upkeep ---
	// Upkeep below this many seconds triggers a team-chat alert from the poll.
	// 1h, deliberately tight: below-24h is the NORMAL state of most TCs, so the
	// old 24h warning re-fired after every restart/redeploy and read as spam.
	// Below-1h is an actual emergency, and the poll (10 min) still catches the
	// 60->0 window comfortably.

	// Promisified getEntityInfo (rpRequest handles the timeout so an unreachable
	// entity can't hang a scan). Resolves { payload, notFound }: notFound is the
	// server explicitly answering "not_found" — the entity was destroyed or picked
	// up. An UNPOWERED device still exists and answers with a payload, so it is
	// NOT notFound; and timeouts/other errors leave notFound false so lag can
	// never delete anything.
	async entityInfoOnce(id) {
		const message = await this.rpRequest((cb) =>
			this.rustplus.getEntityInfo(id, cb),
		);
		const response = (message && message.response) || {};
		const payload = response.entityInfo && response.entityInfo.payload;
		return {
			payload: payload || null,
			// AppEntityType: 1 Switch, 2 Alarm, 3 StorageMonitor (dashboard panels
			// split switch rows from TC-monitor rows by this).
			type: (response.entityInfo && response.entityInfo.type) || null,
			notFound: !!(response.error && response.error.error === "not_found"),
		};
	},

	// One pass over every stored device: read each entity once and share the result
	// between destroyed-device cleanup and the upkeep alerts (upkeep used to run its
	// own full scan). Returns [{ id, name, payload, notFound }], or null when the
	// device list couldn't be read (backend down — do nothing rather than guess).
	//
	// Paced in batches, never one burst: a burst of one getEntityInfo per device
	// overruns the game server's per-player bucket (25 tokens, 3/s refill, shared
	// with the 1.5s team poll) as soon as a base passes ~25 devices, and the
	// server SILENTLY DROPS the excess — no error, just no answer. Object keys
	// scan in ascending numeric order, so it was always the same highest-id
	// devices that vanished: measured live on prod 2026-08-09 (Logan's 30-device
	// base), nw1–nw5 timed out on every scan, the dashboard drew their whole
	// group as "0/0" and disabled its toggle while chat !t toggled it fine.
	// Batch size / gap are statics on the class (tests shorten the gap).
	async scanDevices() {
		let devices;
		try {
			devices = await this.botManager.getDevices(this.botId);
		} catch (err) {
			return null;
		}
		if (!devices) return null;
		const Bot = this.constructor;
		const batchSize = Bot.DEVICE_SCAN_BATCH;
		const gapMs = Bot.DEVICE_SCAN_GAP_MS;
		const ids = Object.keys(devices);
		const out = [];
		for (let i = 0; i < ids.length; i += batchSize) {
			if (i > 0 && gapMs > 0) {
				await new Promise((r) => setTimeout(r, gapMs));
			}
			const rows = await Promise.all(
				ids.slice(i, i + batchSize).map(async (id) => {
					const { payload, type, notFound } = await this.entityInfoOnce(id);
					return { id, name: devices[id], payload, type, notFound };
				}),
			);
			out.push(...rows);
		}
		return out;
	},

	// One device scan, shared by everyone who wants one.
	//
	// scanDevices() costs one getEntityInfo per paired device, paced in batches.
	// That spends a bucket the GAME SERVER enforces — 25 tokens refilling at 3/s
	// per player, and exceeding it drops requests and closes the companion socket,
	// with hot reconnect loops reported to extend the throttle for tens of minutes
	// (see apiLedger.js). The dashboard path was guarded; the chat path was not, so
	// five !upkeep lines on a bot with ten devices was 50 requests in five seconds
	// and the bot went dark.
	//
	// A result younger than maxAgeMs is reused, and callers that arrive while a
	// scan is in flight await THAT scan rather than starting their own.
	// The window is on the CLOCK, not on the result: a failed scan stamps it too,
	// so a bot whose backend is down does not re-dial on every chat line. Callers
	// already treat a null as "say nothing rather than guess".
	async sharedDeviceScan(maxAgeMs = DASHBOARD_DEVICES_MS, now = Date.now()) {
		if (now - this.deviceStatesFetchedAt <= maxAgeMs) {
			return this.deviceStates;
		}
		if (this.deviceScanPromise) return this.deviceScanPromise;

		this.deviceScanInflight = true;
		this.deviceScanPromise = this.scanDevices()
			.then((scans) => {
				if (scans) this.deviceStates = scans;
				return scans;
			})
			.catch(() => null)
			.finally(() => {
				this.deviceScanInflight = false;
				this.deviceScanPromise = null;
				// Stamped even on failure: a bot whose backend is down must not
				// retry the scan on every chat line.
				this.deviceStatesFetchedAt = Date.now();
			});
		return this.deviceScanPromise;
	},

	// Read every paired device and keep the ones that are Tool Cupboards (storage
	// monitors with upkeep). Returns [{ id, name, payload }].
	async collectToolCupboards() {
		const scans = await this.sharedDeviceScan();
		if (!scans) return [];
		return scans.filter((m) => isToolCupboard(m.payload));
	},

	// !upkeep — compact hours-only overview of every paired TC on one line:
	// "main - 3hr10min, outer1 - 10hr05min". The detail (exact time + material
	// stock) moved to !upkeep <name>, same format as the LOW UPKEEP alert.
	async upkeepInfo(args) {
		const name = stripQuotes((args || "").trim());
		if (name) return this.upkeepDetail(name);

		const tcs = await this.collectToolCupboards();
		if (tcs.length === 0) {
			this.sendTeamMessage(
				"No Tool Cupboard monitor paired. Pair a storage monitor on your TC, then !add tc.",
			);
			return;
		}
		for (const line of upkeepSummaryLines(tcs)) {
			this.sendTeamMessage(line);
		}
	},

	// !upkeep <name> — one TC in full: precise time left + upkeep-material stock.
	async upkeepDetail(name) {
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
		const { payload, notFound } = await this.entityInfoOnce(found.id);
		if (notFound) {
			this.sendTeamMessage(
				'"' + found.name + '" no longer exists in game (destroyed or picked up).',
			);
			return;
		}
		if (!payload) {
			this.sendTeamMessage('"' + found.name + "\" didn't answer - try again.");
			return;
		}
		if (!isToolCupboard(payload)) {
			this.sendTeamMessage(
				'"' + found.name + '" is not a TC monitor - it reports no upkeep.',
			);
			return;
		}
		this.sendTeamMessage(
			found.name + " - " + upkeepMessage(payload, (iid) => this.getItemNameById(iid)),
		);
	},

	startDeviceMaintenance() {
		if (this.maintenanceInterval) clearInterval(this.maintenanceInterval);
		this.maintenanceInterval = this.guardedInterval(
			"device maintenance",
			() => this.deviceMaintenance(),
			DEVICE_MAINTENANCE_MS,
		);
	},

	// The 10-min device pass: wipe check first (a wipe empties the whole list, so
	// per-device removals would only spam), then drop devices the server says no
	// longer exist, then upkeep alerts from the same scan.
	async deviceMaintenance() {
		if (!this.rustplus || !this.rustplus.websocket || !this.rustplus.isConnected()) {
			return;
		}
		try {
			if (await this.checkWipe()) return;
			const scans = await this.sharedDeviceScan();
			if (!scans) return;
			await this.removeDestroyedDevices(scans);
			this.applyUpkeepAlerts(scans.filter((s) => !s.notFound));
		} catch (err) {
			this.log.error("device maintenance failed:", err.message);
		}
	},

	// A destroyed/picked-up smart device never comes back under the same id (the
	// replacement pairs with a NEW id), so a "not_found" answer means the stored
	// entry is dead weight: drop it and tell the team. Unpowered-but-standing
	// devices still answer getEntityInfo and are kept.
	async removeDestroyedDevices(scans) {
		for (const scan of scans) {
			if (!scan.notFound) continue;
			const removed = await this.botManager.removeDevice(this.botId, scan.id);
			if (!removed) continue; // backend blip — keep it, retry next pass
			this.upkeepAlerted.delete(String(scan.id));
			this.noteDevicesChanged();
			this.noteDeviceGroupsChanged(); // backend pruned it out of its group
			this.sendTeamMessage(
				'Removed "' +
					scan.name +
					'" (id ' +
					scan.id +
					") - it no longer exists in game (destroyed or picked up).",
			);
		}
	},

	// Upkeep alerts from an existing scan (diffUpkeepAlerts ignores non-TC
	// payloads). Two tiers: crossing below 1h warns once, actually running OUT
	// escalates once more — the base is decaying at that point. Each tier fires
	// once and only re-arms after a refill above the threshold (no respam).
	applyUpkeepAlerts(monitors) {
		if (!monitors || monitors.length === 0) return;
		const { alerts, nextAlerted } = diffUpkeepAlerts(
			monitors,
			UPKEEP_THRESHOLD_SECS,
			this.upkeepAlerted,
			(iid) => this.getItemNameById(iid),
		);
		this.upkeepAlerted = nextAlerted;
		for (const a of alerts) {
			if (a.tier !== "expired") {
				this.sendTeamMessage("LOW UPKEEP " + a.name + " - " + a.message);
				continue;
			}
			// Name what ran out — "refill the TC" doesn't say WHICH pile to haul.
			const missing = missingUpkeepText(a.payload, (iid) =>
				this.getItemNameById(iid),
			);
			this.sendTeamMessage(
				"UPKEEP EXPIRED " +
					a.name +
					" - base is decaying" +
					(missing ? ", " + missing : "") +
					"!",
			);
		}
	},
};
