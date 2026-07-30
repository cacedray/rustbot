// dashboardSnapshot: pure assembly of the live-dashboard payloads from bot +
// feed in-memory state. Timestamp normalization (proto seconds vs feed ms,
// 0-vs-null "never" sentinels) is the part worth pinning down.
const test = require("node:test");
const assert = require("node:assert");

const {
	buildDashboardSnapshot,
	mapVersionOf,
	mapMetaOf,
} = require("./dashboardSnapshot.js");
const { AFK_AFTER_MS } = require("../rustplus/teamTimes.js");

// Long-ish stand-in: protobuf steamIds stringify via toString(), same as here.
const long = (s) => ({ toString: () => s });

const NOW = 1_753_000_000_000;

const serverInfo = () => ({
	name: "Test Server",
	mapSize: 4250,
	wipeTime: 1_752_000_000, // proto unix-seconds
	seed: 1387371408,
	players: 143,
	maxPlayers: 200,
	queuedPlayers: 6,
});

test("buildDashboardSnapshot is null without a bot, degrades per-field otherwise", () => {
	assert.equal(buildDashboardSnapshot(null, NOW), null);

	// Bot just constructed: no serverInfo, no teamInfo, no feed yet.
	const snap = buildDashboardSnapshot({ botId: "b1" }, NOW);
	assert.equal(snap.now, NOW);
	assert.equal(snap.server, null);
	assert.equal(snap.mapVersion, null);
	assert.equal(snap.team, null);
	assert.equal(snap.events, null);
	assert.deepEqual(snap.vendys, []);
	assert.deepEqual(snap.groups, []);
	// A healthy (and an unset) pairing latch must read as null, not as an object
	// with ok:false — the web treats any truthy `pairing` as "refused".
	assert.equal(snap.pairing, null);
});

test("a healthy pairing latch is still null in the snapshot", () => {
	const bot = { botId: "b1", pairing: { broken: false, rejects: 1, since: 0, error: null } };
	assert.equal(buildDashboardSnapshot(bot, NOW).pairing, null);
});

test("a rejected pairing rides the snapshot with a user-facing detail", () => {
	// The state a bot lands in after two consecutive getInfo -> not_found, which
	// is what [US East] Facepunch Premium 4 did on 2026-07-30.
	const bot = {
		botId: "b1",
		pairing: { broken: true, rejects: 2, since: NOW - 60_000, error: "not_found" },
	};
	const snap = buildDashboardSnapshot(bot, NOW);
	assert.equal(snap.pairing.ok, false);
	assert.equal(snap.pairing.error, "not_found");
	assert.equal(snap.pairing.since, NOW - 60_000);
	assert.match(snap.pairing.detail, /no record/i);
	// User-visible copy: no em dashes (house rule).
	assert.ok(!snap.pairing.detail.includes("—"));
});

test("groups ride the snapshot with per-member online flags", () => {
	const groupTracker = {
		groups: new Map([
			[
				"F5",
				{
					x: 800,
					y: 912,
					members: new Map([
						["42", { name: "Peter", online: true, lastSeenAt: NOW - 1000 }],
						// Seen longer ago: the group's lastSeen is the NEWEST sighting.
						["43", { name: "Bob", online: false, lastSeenAt: NOW - 90_000 }],
					]),
				},
			],
		]),
	};
	const snap = buildDashboardSnapshot({ serverInfo: serverInfo(), groupTracker }, NOW);
	assert.deepEqual(snap.groups, [
		{
			name: "F5",
			x: 800,
			y: 912,
			members: [
				{ bmId: "42", name: "Peter", online: true },
				{ bmId: "43", name: "Bob", online: false },
			],
			lastSeen: NOW - 1000,
		},
	]);
});

test("server block converts wipeTime seconds to ms and carries the queue", () => {
	const snap = buildDashboardSnapshot({ serverInfo: serverInfo() }, NOW);
	assert.deepEqual(snap.server, {
		name: "Test Server",
		mapSize: 4250,
		wipeTime: 1_752_000_000_000,
		players: 143,
		maxPlayers: 200,
		queuedPlayers: 6,
	});
	assert.equal(snap.mapVersion, "1387371408:4250:1752000000");
});

test("time/switches/tcs are null before the lazy caches ever filled", () => {
	const snap = buildDashboardSnapshot({ serverInfo: serverInfo() }, NOW);
	assert.equal(snap.time, null);
	assert.equal(snap.switches, null);
	assert.equal(snap.tcs, null);
});

test("switches keep only answering type-1 entities; unknown payload -> value null", () => {
	const snap = buildDashboardSnapshot(
		{
			deviceStates: [
				{ id: 101, name: "main door", type: 1, payload: { value: true }, notFound: false },
				{ id: 102, name: "furnaces", type: 1, payload: { value: false }, notFound: false },
				{ id: 103, name: "lagged", type: 1, payload: null, notFound: false },
				{ id: 104, name: "alarm-104", type: 2, payload: { value: false }, notFound: false },
				{ id: 105, name: "tc", type: 3, payload: { hasProtection: true }, notFound: false },
				{ id: 106, name: "gone", type: 1, payload: { value: true }, notFound: true },
			],
		},
		NOW,
	);
	assert.deepEqual(snap.switches, [
		{ id: "101", name: "main door", value: true },
		{ id: "102", name: "furnaces", value: false },
		{ id: "103", name: "lagged", value: null },
	]);
});

test("tcs sum upkeep materials across slots and null out an expired timer", () => {
	const expirySecs = Math.floor(NOW / 1000) + 8 * 3600; // 8h left
	const snap = buildDashboardSnapshot(
		{
			deviceStates: [
				{
					id: 201,
					name: "main base",
					type: 3,
					notFound: false,
					payload: {
						hasProtection: true,
						protectionExpiry: expirySecs,
						capacity: 29, // 24 resource slots + 5 tool slots
						items: [
							{ itemId: -151838493, quantity: 1000 }, // wood
							{ itemId: -151838493, quantity: 400 }, // wood, second slot
							{ itemId: -2099697608, quantity: 800 }, // stone
							{ itemId: 69511070, quantity: 3100 }, // frags
							{ itemId: 12345, quantity: 9 }, // a tool — not upkeep
						],
					},
				},
				{
					id: 202,
					name: "decayed",
					type: 3,
					notFound: false,
					payload: { hasProtection: true, protectionExpiry: 1, items: [] },
				},
				{ id: 203, name: "box monitor", type: 3, notFound: false, payload: { hasProtection: false } },
			],
		},
		NOW,
	);
	assert.deepEqual(snap.tcs, [
		{
			id: "201",
			name: "main base",
			expiresAt: expirySecs * 1000,
			materials: { wood: 1400, stone: 800, frags: 3100, hqm: 0 },
			// 4 material stacks (both wood stacks count separately, the tool does
			// NOT) out of the 24-slot resource grid — capacity 29 minus 5 tool
			// slots, which are not upkeep storage.
			slots: { used: 4, capacity: 24 },
		},
		{
			id: "202",
			name: "decayed",
			expiresAt: null,
			materials: { wood: 0, stone: 0, frags: 0, hqm: 0 },
			slots: null, // no capacity in the payload -> the panel hides the bar
		},
	]);
});

test("empty slots and zero-quantity stacks don't count as used", () => {
	const snap = buildDashboardSnapshot(
		{
			deviceStates: [
				{
					id: 301,
					name: "outer",
					type: 3,
					notFound: false,
					payload: {
						hasProtection: true,
						protectionExpiry: Math.floor(NOW / 1000) + 3600,
						capacity: 29,
						items: [
							{ itemId: -151838493, quantity: 1000 },
							{ itemId: 69511070, quantity: 0 }, // emptied slot
						],
					},
				},
			],
		},
		NOW,
	);
	assert.deepEqual(snap.tcs[0].slots, { used: 1, capacity: 24 });
});

test("time cache passes through as-is", () => {
	const gameTime = {
		time: 18.7,
		sunrise: 7,
		sunset: 19.5,
		dayLengthMinutes: 60,
		fetchedAt: NOW - 5000,
	};
	const snap = buildDashboardSnapshot({ gameTime }, NOW);
	assert.deepEqual(snap.time, gameTime);
});

test("team members merge teamTimesState and normalize proto timestamps", () => {
	const state = new Map();
	state.set("76500000000000001", {
		name: "Nils",
		isOnline: true,
		onlineSince: NOW - 3_600_000,
		x: 100,
		y: 200,
		lastMovedAt: NOW - 60_000, // moved a minute ago -> not AFK
		afkAnnounced: false,
	});
	const bot = {
		teamInfo: {
			leaderSteamId: long("76500000000000001"),
			members: [
				{
					steamId: long("76500000000000001"),
					name: "Nils",
					x: 100,
					y: 200,
					isOnline: true,
					isAlive: true,
					spawnTime: 1_752_990_000, // seconds
					deathTime: 0, // 0 = never
				},
				// Not in teamTimesState (just joined): state fields null.
				{
					steamId: long("76500000000000002"),
					name: "Marlo",
					x: 0,
					y: 0,
					isOnline: false,
					isAlive: false,
					spawnTime: 0,
					deathTime: 1_752_980_000,
				},
			],
		},
		teamTimesState: state,
		// Marlo has a persisted last-online stamp from before this restart;
		// Nils' rides the live poll.
		teamLastOnline: new Map([
			["76500000000000001", NOW],
			["76500000000000002", NOW - 86_400_000],
		]),
	};
	const team = buildDashboardSnapshot(bot, NOW).team;
	assert.equal(team.leaderSteamId, "76500000000000001");
	assert.deepEqual(team.members[0], {
		steamId: "76500000000000001",
		name: "Nils",
		x: 100,
		y: 200,
		isOnline: true,
		isAlive: true,
		spawnTime: 1_752_990_000_000,
		deathTime: null,
		onlineSince: NOW - 3_600_000,
		lastMovedAt: NOW - 60_000,
		lastOnlineAt: NOW,
		isAfk: false,
	});
	assert.deepEqual(team.members[1], {
		steamId: "76500000000000002",
		name: "Marlo",
		x: 0,
		y: 0,
		isOnline: false,
		isAlive: false,
		spawnTime: null,
		deathTime: 1_752_980_000_000,
		onlineSince: null,
		lastMovedAt: null,
		lastOnlineAt: NOW - 86_400_000,
		isAfk: false,
	});
});

test("isAfk requires online + alive + idle past the teamTimes threshold", () => {
	const member = (over) => ({
		steamId: long("1"),
		name: "P",
		x: 5,
		y: 5,
		isOnline: true,
		isAlive: true,
		...over,
	});
	const stateWith = (lastMovedAt) => {
		const m = new Map();
		m.set("1", { lastMovedAt, onlineSince: NOW, x: 5, y: 5 });
		return m;
	};
	const afkOf = (m, state) =>
		buildDashboardSnapshot({ teamInfo: { members: [m] }, teamTimesState: state }, NOW)
			.team.members[0].isAfk;

	assert.equal(afkOf(member(), stateWith(NOW - AFK_AFTER_MS)), true);
	assert.equal(afkOf(member(), stateWith(NOW - AFK_AFTER_MS + 1000)), false);
	// Dead or offline members are never AFK, however long idle.
	assert.equal(afkOf(member({ isAlive: false }), stateWith(NOW - AFK_AFTER_MS)), false);
	assert.equal(afkOf(member({ isOnline: false }), stateWith(NOW - AFK_AFTER_MS)), false);
});

test("events normalize the feed's mixed 0/null 'never' sentinels", () => {
	// Fresh-feed init values: lastHeli 0, the others null (MarkerFeed ctor).
	const fresh = buildDashboardSnapshot(
		{ feed: { lastHeli: 0, lastCargo: null, lastLarge: null, lastSmall: null } },
		NOW,
	).events;
	assert.deepEqual(fresh.heli, {
		active: null,
		lastSpawn: null,
		lastGone: null,
		crash: null, // nothing has been shot down on this map yet
	});
	assert.deepEqual(fresh.cargo, { active: null, lastSpawn: null, lastGone: null });
	assert.deepEqual(fresh.largeOil, { lastCalled: null });
	assert.deepEqual(fresh.smallOil, { lastCalled: null });
	assert.deepEqual(fresh.deepsea, { open: false, marker: null });

	const live = buildDashboardSnapshot(
		{
			feed: {
				heliMarker: { id: 9, x: 1000, y: 2000, type: 8 },
				lastHeli: NOW - 120_000,
				heliLeft: null,
				cargoMarker: null,
				lastCargo: NOW - 7_200_000,
				cargoLeft: NOW - 3_600_000,
				lastLarge: NOW - 780_000,
				lastSmall: null,
				deepseaIds: new Set([1, 2]),
				deepseaMarker: { id: 1, x: -500, y: 4300, type: 3 },
			},
		},
		NOW,
	).events;
	assert.deepEqual(live.heli, {
		active: { x: 1000, y: 2000 },
		lastSpawn: NOW - 120_000,
		lastGone: null,
		crash: null,
	});
	assert.deepEqual(live.cargo, {
		active: null,
		lastSpawn: NOW - 7_200_000,
		lastGone: NOW - 3_600_000,
	});
	assert.deepEqual(live.largeOil, { lastCalled: NOW - 780_000 });
	assert.deepEqual(live.smallOil, { lastCalled: null });
	assert.deepEqual(live.deepsea, { open: true, marker: { x: -500, y: 4300 } });
});

test("vendys keep only type-3 markers and strip sellOrders", () => {
	const snap = buildDashboardSnapshot(
		{
			feed: {
				latestMarkers: [
					{
						id: 1,
						type: 3,
						x: 10,
						y: 20,
						name: "Shop",
						outOfStock: false,
						sellOrders: [{ itemId: 1, quantity: 5 }],
					},
					{ id: 2, type: 3, x: 30, y: 40 }, // nameless vendy
					{ id: 3, type: 5, x: 50, y: 60 }, // cargo — not a vendy
					{ id: 4, type: 4, x: 70, y: 80 }, // ch47
				],
			},
		},
		NOW,
	);
	assert.deepEqual(snap.vendys, [
		{ id: 1, x: 10, y: 20, name: "Shop", outOfStock: false },
		{ id: 2, x: 30, y: 40, name: null, outOfStock: false },
	]);
});

test("mapVersionOf needs mapSize+wipeTime, tolerates a missing seed", () => {
	assert.equal(mapVersionOf(null), null);
	assert.equal(mapVersionOf({ mapSize: 4250 }), null);
	assert.equal(mapVersionOf(serverInfo()), "1387371408:4250:1752000000");
	const noSeed = { ...serverInfo(), seed: undefined };
	assert.equal(mapVersionOf(noSeed), "?:4250:1752000000");
	// Stable: same info -> same string (the client compares across pushes).
	assert.equal(mapVersionOf(serverInfo()), mapVersionOf(serverInfo()));
});

test("mapMetaOf is null until feed.map and serverInfo both exist", () => {
	assert.equal(mapMetaOf(null, serverInfo()), null);
	assert.equal(mapMetaOf({ map: null }, serverInfo()), null);
	const map = {
		width: 2000,
		height: 2000,
		oceanMargin: 500,
		background: "#0e3a52",
		jpgImage: Buffer.from([1, 2, 3]),
		monuments: [{ token: "airfield_display_name", x: 100, y: 200, extra: "x" }],
	};
	assert.equal(mapMetaOf({ map }, null), null);
	assert.deepEqual(mapMetaOf({ map }, serverInfo()), {
		mapVersion: "1387371408:4250:1752000000",
		mapSize: 4250,
		imageWidth: 2000,
		imageHeight: 2000,
		oceanMargin: 500,
		background: "#0e3a52",
		monuments: [{ token: "airfield_display_name", x: 100, y: 200 }],
	});
});

test("device groups ride the snapshot with the GROUP's own state", () => {
	const snap = buildDashboardSnapshot(
		{
			deviceGroupsCache: {
				base: { devices: [1, 2, 3], on: true },
				lights: { devices: [], on: false }, // created, nothing added yet
			},
		},
		NOW,
	);
	assert.deepEqual(snap.deviceGroups, [
		{ name: "base", on: true, members: ["1", "2", "3"] },
		{ name: "lights", on: false, members: [] },
	]);
});

test("device groups are null until the cache first fills", () => {
	assert.equal(buildDashboardSnapshot({ botId: "b1" }, NOW).deviceGroups, null);
});

test("a device claimed by two groups is drawn under the first only", () => {
	// Pre-rule data: 2 was in both. The panel splits devices into groups and
	// "ungrouped", so a duplicate would render the same switch twice.
	const snap = buildDashboardSnapshot(
		{
			deviceGroupsCache: {
				base: { devices: [1, 2], on: true },
				outer: { devices: [2, 3], on: false },
			},
		},
		NOW,
	);
	assert.deepEqual(snap.deviceGroups, [
		{ name: "base", on: true, members: ["1", "2"] },
		{ name: "outer", on: false, members: ["3"] },
	]);
});

test("tracked players ride the snapshot; empty without a tracker", () => {
	const playerTracker = {
		tracked: new Map([
			// Renamed since !track time; seen a second ago.
			["42", { trackedName: "peter", lastName: "PeterNew", online: true, lastSeenAt: NOW - 1000 }],
			// Never caught online since the bot started -> lastSeen null.
			["77", { trackedName: "ghost", lastName: "ghost", online: false }],
		]),
	};
	const snap = buildDashboardSnapshot({ playerTracker }, NOW);
	assert.deepEqual(snap.trackedPlayers, [
		{ bmId: "42", name: "PeterNew", trackedName: "peter", online: true, lastSeen: NOW - 1000 },
		{ bmId: "77", name: "ghost", trackedName: "ghost", online: false, lastSeen: null },
	]);
	assert.deepEqual(buildDashboardSnapshot({ botId: "b1" }, NOW).trackedPlayers, []);
});

test("a group nobody has ever been seen in reports lastSeen null", () => {
	const groupTracker = {
		groups: new Map([
			["A1", { x: 0, y: 0, members: new Map([["9", { name: "Ghost", online: false }]]) }],
			["A2", { x: 0, y: 0, members: new Map() }], // placed, no members yet
		]),
	};
	const groups = buildDashboardSnapshot({ groupTracker }, NOW).groups;
	assert.equal(groups[0].lastSeen, null);
	assert.equal(groups[1].lastSeen, null);
});

test("snapshot carries the crash site verbatim; null without one", () => {
	const feed = { heliDown: { x: 120, y: 340, at: NOW - 60_000 } };
	const snap = buildDashboardSnapshot({ feed }, NOW);
	assert.deepEqual(snap.events.heli.crash, { x: 120, y: 340, at: NOW - 60_000 });
	assert.equal(buildDashboardSnapshot({ feed: {} }, NOW).events.heli.crash, null);
});
