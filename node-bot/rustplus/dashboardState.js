// The live dashboard's lazy caches, and the web-side device actions.
//
// Mixed into RustPlusBot.prototype. Everything here is driven by SOMEBODY
// WATCHING: getDashboardSnapshot calls maybeRefreshDashboardState on every
// read, so an idle bot pays no extra Rust+ tokens at all and a watched one pays
// a bounded handful per minute. That is the whole design — the snapshot read
// itself stays synchronous and free, and fresh data lands in these caches for a
// LATER push.
//
// The intervals below are the token budget written down. Each is per WATCHED
// bot against a game-server bucket of 25 that refills at 3/s and is shared with
// the 1.5s team poll.

const { currentRate, nextSunEvent } = require("./gameClock.js");
const { classifyGroupSet } = require("./deviceGroups.js");

const DASHBOARD_TIME_MS = 60 * 1000; // getTime while watched: 1 token/min
const MAX_TRANSLATE_CHARS = 200;
const DASHBOARD_DEVICES_MS = 60 * 1000; // device scan while watched: N tokens/min
const DASHBOARD_GROUPS_MS = 10 * 1000; // groups re-read: backend only, 0 Rust+ cost
const DASHBOARD_INFO_MS = 30 * 1000;

module.exports = {
	// --- Live-dashboard lazy refresh + web actions ---
	// Longest text one !translate may bill to the shared DeepL key.

	// getInfo while watched: 2 tokens/min. Faster than the others because this
	// is the population counter in the page header — a minute-old pop on a 350-
	// slot server reads as broken.

	// Fire-and-forget: called from every getDashboardSnapshot read. The read
	// itself stays synchronous and zero-cost — fresh data lands in the caches
	// for a LATER push (at the 2s push cadence the lag is invisible). Stamps
	// fetchedAt even on failure so a broken call can't turn into a hammer.
	maybeRefreshDashboardState() {
		if (
			this.stopped ||
			!this.rustplus ||
			!this.rustplus.websocket ||
			!this.rustplus.isConnected()
		) {
			return;
		}
		const now = Date.now();
		if (
			!this.gameTimeInflight &&
			now - this.gameTimeFetchedAt > DASHBOARD_TIME_MS
		) {
			this.gameTimeInflight = true;
			this.rpRequest((cb) => this.rustplus.getTime(cb)).then((msg) => {
				this.gameTimeInflight = false;
				this.gameTimeFetchedAt = Date.now();
				const t = msg && msg.response && msg.response.time;
				if (t) this.gameTime = this.noteGameTime(t);
			});
		}
		// Live pop/queue for the header. Replaces serverInfo wholesale, which also
		// keeps mapSize/seed/wipeTime current for grid math and the client's
		// mapVersion — the wipe BASELINE is the persisted one (see checkWipe), so
		// refreshing this can't disturb wipe detection. A partial/failed answer is
		// dropped rather than clobbering a good one.
		if (
			!this.serverInfoInflight &&
			now - this.serverInfoFetchedAt > DASHBOARD_INFO_MS
		) {
			this.serverInfoInflight = true;
			this.rpRequest((cb) => this.rustplus.getInfo(cb)).then((msg) => {
				this.serverInfoInflight = false;
				this.serverInfoFetchedAt = Date.now();
				const info = msg && msg.response && msg.response.info;
				if (info && info.mapSize) this.serverInfo = info;
			});
		}
		this.maybeRefreshDeviceState(now);
	},

	// The device half of the lazy dashboard refresh, callable on its own: the
	// admin panel's devices read (BotManager.getDevicesSnapshot) kicks THIS
	// rather than the whole dashboard set, so watching a bot's admin page costs
	// the device scan but not the getTime/getInfo cadence a live-map viewer pays.
	maybeRefreshDeviceState(now = Date.now()) {
		// A latched bot is refused every request by the game server, so polling on
		// a viewer's behalf spends tokens that can only come back as errors — and
		// keeps the socket busy enough to look alive. The half-hour re-probe is
		// the only thing allowed to talk to a broken pairing.
		if (this.pairingBroken) return;
		if (
			this.stopped ||
			!this.rustplus ||
			!this.rustplus.websocket ||
			!this.rustplus.isConnected()
		) {
			return;
		}
		// Same shared scan the chat commands take, so a viewer opening the panel
		// while someone types !upkeep costs one scan between them, not two.
		this.sharedDeviceScan(DASHBOARD_DEVICES_MS, now);
		// Groups used to ride the device-scan interval, which meant a !gadd could
		// sit invisible for a minute AND was skipped entirely whenever the scan
		// was in flight or not yet due. This is a BACKEND read, not a Rust+ call —
		// it costs nothing against the game's token bucket — so it gets its own,
		// much shorter clock. Mutations write straight through (see
		// noteDeviceGroupsChanged); this loop is the safety net that catches
		// changes made outside this instance, e.g. the backend pruning group
		// membership when a device is removed.
		if (
			!this.deviceGroupsInflight &&
			now - this.deviceGroupsFetchedAt > DASHBOARD_GROUPS_MS
		) {
			this.deviceGroupsInflight = true;
			this.fetchDeviceGroups().then((groups) => {
				this.deviceGroupsInflight = false;
				this.deviceGroupsFetchedAt = Date.now();
				if (groups !== undefined) this.deviceGroupsCache = groups;
			});
		}
	},

	// Every getTime answer, wherever it came from, teaches the rate curve — the
	// clock's speed varies ~10x over a day and no AppTime field describes that
	// shape, so it has to be observed (see gameClock.js). Returns the cache
	// entry the dashboard ships: the raw payload plus the two answers the web
	// would otherwise have to recompute (and get wrong).
	noteGameTime(t) {
		if (!t) return this.gameTime;
		const fetchedAt = Date.now();
		this.clockCurve.note(t.time, fetchedAt);
		const next = nextSunEvent(t, this.clockCurve);
		return {
			time: t.time,
			sunrise: t.sunrise,
			sunset: t.sunset,
			dayLengthMinutes: t.dayLengthMinutes,
			// Server's manual time multiplier (1 on both prod servers) — NOT the
			// day/night curve, which is what minPerGameHour carries.
			timeScale: t.timeScale,
			minPerGameHour: currentRate(t, this.clockCurve),
			nextEvent: {
				kind: next.kind,
				at: next.at,
				minutes: next.realMinutes,
				learned: next.learned,
			},
			fetchedAt,
		};
	},

	// --- Dashboard cache invalidation ---
	// Anything that changes the device registry or the groups map has to reach
	// the web panel on the NEXT 2s push, not whenever the lazy interval next
	// comes round — a !gadd that takes a minute (or a page reload) to show up
	// reads as broken. Groups arrive with the new map already in hand, so they
	// are written through and the fetch clock reset; device rows need a real
	// entity scan, so they can only be marked stale.

	// Registry changed (!add / !remove / destroyed device / wipe purge): the next
	// snapshot read rescans instead of waiting out DASHBOARD_DEVICES_MS.
	noteDevicesChanged() {
		this.deviceStatesFetchedAt = 0;
	},

	// Groups changed. Pass the new map to publish it immediately; pass nothing
	// when the change happened backend-side (device removal prunes membership)
	// and only the re-read is due.
	noteDeviceGroupsChanged(groups) {
		if (groups) this.deviceGroupsCache = groups;
		this.deviceGroupsFetchedAt = 0;
	},

	// One switch's live value changed (chat !toggle / !toggleh). Patching the
	// cached payload keeps the web row in step without spending a scan — same
	// trick setDeviceValueFromWeb uses for the web's own flips.
	noteDeviceValue(deviceId, value) {
		if (!this.deviceStates) return;
		const dev = this.deviceStates.find((d) => String(d.id) === String(deviceId));
		if (dev && dev.payload) dev.payload.value = !!value;
	},

	// Web dashboard group toggle — silent, same contract as the switch one
	// above. The group owns the state: it's persisted FIRST (so the flip sticks
	// even when a member is unpowered/unreachable) and every member is then SET
	// to it, never flipped individually — that's what makes a mixed group
	// converge, exactly like !t does in game.
	async setGroupValueFromWeb(groupName, value) {
		if (!this.rustplus || !this.rustplus.websocket || !this.rustplus.isConnected()) {
			return false;
		}
		const groups = await this.fetchDeviceGroups();
		if (groups === undefined) return false;
		const verdict = classifyGroupSet(groups, groupName, value);
		if (verdict.kind !== "ok") return false;
		const saved = await this.botManager.setDeviceGroups(this.botId, verdict.groups);
		if (!saved) return false;
		this.noteDeviceGroupsChanged(verdict.groups); // next push confirms, no refetch
		await Promise.all(
			verdict.members.map((id) =>
				this.rpRequest((cb) =>
					this.rustplus.setEntityValue(id, verdict.newState, cb),
				),
			),
		);
		// Member switches now read the new state; keep the switch rows in step
		// instead of showing stale values until the next 60s scan.
		for (const id of verdict.members) this.noteDeviceValue(id, verdict.newState);
		return true;
	},

	// Web dashboard switch toggle — silent (no team-chat line, unlike !toggle).
	// The cache is updated on success so the next 2s push confirms the flip
	// without waiting out the 60s scan interval.
	async setDeviceValueFromWeb(deviceId, value) {
		if (!this.rustplus || !this.rustplus.websocket || !this.rustplus.isConnected()) {
			return false;
		}
		const resp = await this.rpRequest((cb) =>
			this.rustplus.setEntityValue(deviceId, !!value, cb),
		);
		const err = resp && resp.response && resp.response.error;
		const ok = !!resp && !err;
		if (ok) this.noteDeviceValue(deviceId, value);
		return ok;
	},
};

module.exports.DASHBOARD_DEVICES_MS = DASHBOARD_DEVICES_MS;
module.exports.DASHBOARD_GROUPS_MS = DASHBOARD_GROUPS_MS;
module.exports.DASHBOARD_INFO_MS = DASHBOARD_INFO_MS;
module.exports.DASHBOARD_TIME_MS = DASHBOARD_TIME_MS;
