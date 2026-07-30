// Live-dashboard snapshot assembly (web "live map" page) — pure functions over
// the in-memory state the existing polls already maintain (bot.teamInfo,
// bot.teamTimesState, bot.serverInfo, feed.*). No I/O, no Rust+ calls; the
// callers in BotManager are plain read-throughs, same contract as
// getTeamSnapshot.
//
// Timestamp conventions in the OUTPUT: everything is epoch MILLISECONDS or
// null ("never"). Inputs are mixed: proto uint32s (spawnTime/deathTime/
// wipeTime) are unix SECONDS with 0 = never, while MarkerFeed timestamps are
// already ms but use 0 AND null interchangeably as "never" (lastHeli inits to
// 0, lastCargo/lastLarge/lastSmall to null) — both normalize to null here.
const { AFK_AFTER_MS } = require("../rustplus/teamTimes.js");
const {
	isToolCupboard,
	upkeepSlots,
	UPKEEP_MATERIAL_ORDER,
} = require("../rustplus/upkeep.js");
const { dedupeMembership } = require("../rustplus/deviceGroups.js");
const { describePairing } = require("../rustplus/pairingState.js");

// AppEntityType.Switch — dashboard switch rows are type-filtered so alarms
// and storage monitors never grow a toggle.
const ENTITY_TYPE_SWITCH = 1;

// proto uint32 unix-seconds -> ms | null
function secToMs(v) {
	const n = Number(v) || 0;
	return n > 0 ? n * 1000 : null;
}

// already-ms feed timestamp (0/null = never) -> ms | null
function msOrNull(v) {
	const n = Number(v) || 0;
	return n > 0 ? n : null;
}

function point(marker) {
	return marker ? { x: marker.x, y: marker.y } : null;
}

// Identity of the CURRENT map: a wipe changes wipeTime (and usually seed), so
// the web client compares this across snapshots to know when its cached map
// image + monuments went stale. Raw seconds/ints — only ever compared, never
// parsed.
function mapVersionOf(serverInfo) {
	if (!serverInfo || !serverInfo.mapSize || !serverInfo.wipeTime) return null;
	const seed = serverInfo.seed != null ? serverInfo.seed : "?";
	return `${seed}:${serverInfo.mapSize}:${serverInfo.wipeTime}`;
}

function teamOf(bot, now) {
	const ti = bot.teamInfo;
	if (!ti || !ti.members) return null;
	const state = bot.teamTimesState || null;
	// steamId -> epoch ms of the last poll that saw them online; persisted on
	// the bot doc, so it's meaningful right after a restart (unlike the
	// session-scoped teamTimes state above).
	const lastOnline = bot.teamLastOnline || null;
	return {
		leaderSteamId: ti.leaderSteamId ? String(ti.leaderSteamId) : null,
		members: ti.members.map((m) => {
			const id = String(m.steamId);
			const st = state ? state.get(id) : null;
			const lastMovedAt = st && st.lastMovedAt != null ? st.lastMovedAt : null;
			const lastOnlineAt =
				lastOnline && lastOnline.has(id) ? lastOnline.get(id) : null;
			return {
				steamId: id,
				name: m.name,
				x: m.x || 0,
				y: m.y || 0,
				isOnline: !!m.isOnline,
				isAlive: !!m.isAlive,
				spawnTime: secToMs(m.spawnTime),
				deathTime: secToMs(m.deathTime),
				onlineSince: st && st.onlineSince != null ? st.onlineSince : null,
				lastMovedAt,
				// null = never seen online by this bot ("—" on the web, no
				// made-up age). ~now while they're online.
				lastOnlineAt,
				// Same rule as the !teamtimes announcer: only an online, alive
				// member can be AFK (a corpse not moving carries no signal).
				isAfk: !!(
					m.isOnline &&
					m.isAlive &&
					lastMovedAt != null &&
					now - lastMovedAt >= AFK_AFTER_MS
				),
			};
		}),
	};
}

function eventsOf(feed) {
	if (!feed) return null;
	return {
		heli: {
			active: point(feed.heliMarker),
			lastSpawn: msOrNull(feed.lastHeli),
			lastGone: msOrNull(feed.heliLeft),
			// Where the last SHOT-DOWN heli fell (null after a plain despawn, or
			// once a wipe cleared it). The client draws it for a while and ages
			// it out itself — the feed keeps the fact, not the countdown.
			crash: feed.heliDown
				? { x: feed.heliDown.x, y: feed.heliDown.y, at: feed.heliDown.at }
				: null,
		},
		cargo: {
			active: point(feed.cargoMarker),
			lastSpawn: msOrNull(feed.lastCargo),
			lastGone: msOrNull(feed.cargoLeft),
		},
		largeOil: { lastCalled: msOrNull(feed.lastLarge) },
		smallOil: { lastCalled: msOrNull(feed.lastSmall) },
		deepsea: {
			open: feed.deepseaIds != null,
			marker: point(feed.deepseaMarker),
		},
	};
}

// Smart-switch rows from the lazy device scan (bot.deviceStates). Only
// answering type-1 entities qualify — alarms/monitors never grow a toggle,
// and a timed-out payload renders as unknown rather than guessed.
function switchesOf(deviceStates) {
	if (!deviceStates) return null; // no scan yet — panel shows its skeleton
	return deviceStates
		.filter((d) => d && !d.notFound && d.type === ENTITY_TYPE_SWITCH)
		.map((d) => ({
			id: String(d.id),
			name: d.name,
			value: d.payload ? !!d.payload.value : null,
		}));
}

// Device groups (!newgroup/!gadd) for the switches panel. The GROUP owns its
// on/off state, so that's what the row draws — members are set to it, never
// polled for it. Empty groups still list: they exist, they just say "0 devices"
// and can't be toggled. null = the cache has never filled (bot just started).
function deviceGroupsOf(cache) {
	if (!cache) return null;
	// Deduped: a device belongs to exactly one group, and a map written before
	// that rule would otherwise draw the same switch under several groups.
	return Object.entries(dedupeMembership(cache)).map(([name, g]) => ({
		name,
		on: !!(g && g.on),
		members: (g && g.devices) || [],
	}));
}

// TC-upkeep rows from the same scan: any answering monitor with protection.
function tcsOf(deviceStates, now) {
	if (!deviceStates) return null;
	return deviceStates
		.filter((d) => d && !d.notFound && isToolCupboard(d.payload))
		.map((d) => {
			const totals = new Map();
			for (const i of d.payload.items || []) {
				if (!i || !(Number(i.quantity) > 0)) continue;
				const id = Number(i.itemId);
				if (!UPKEEP_MATERIAL_ORDER.includes(id)) continue;
				totals.set(id, (totals.get(id) || 0) + Number(i.quantity));
			}
			const [wood, stone, frags, hqm] = UPKEEP_MATERIAL_ORDER.map(
				(id) => totals.get(id) || 0,
			);
			const expiresAt = secToMs(d.payload.protectionExpiry);
			return {
				id: String(d.id),
				name: d.name,
				expiresAt: expiresAt && expiresAt > now ? expiresAt : null, // null = decaying
				materials: { wood, stone, frags, hqm },
				// Material stacks out of the 24-slot resource grid — the 5 tool
				// slots are not upkeep storage (see upkeep.js upkeepSlots).
				slots: upkeepSlots(d.payload),
			};
		});
}

// Vending machines for the map layer. sellOrders are deliberately STRIPPED —
// they dominate the payload (dozens of orders per shop) and the map only needs
// dots; shop contents stay a !price/!find feature.
function vendysOf(feed) {
	if (!feed || !feed.latestMarkers) return [];
	return feed.latestMarkers
		.filter((m) => m.type === 3)
		.map((m) => ({
			id: m.id,
			x: m.x,
			y: m.y,
			name: m.name || null,
			outOfStock: !!m.outOfStock,
		}));
}

// Map groups for the dashboard layer: name/position plus members with the
// online flags the tracker's roster poll maintains. Small by construction
// (a handful of groups, a handful of members each).
function groupsOf(groupTracker) {
	if (!groupTracker || !groupTracker.groups) return [];
	const out = [];
	groupTracker.groups.forEach((g, name) => {
		const members = [];
		// Newest sighting across the members = when this group was last around.
		// null until a poll has caught one of them online (see applyRoster).
		let lastSeen = null;
		g.members.forEach((info, bmId) => {
			members.push({ bmId, name: info.name, online: !!info.online });
			const at = Number(info.lastSeenAt) || 0;
			if (at > 0 && (lastSeen === null || at > lastSeen)) lastSeen = at;
		});
		out.push({ name, x: g.x, y: g.y, members, lastSeen });
	});
	return out;
}

// Individually tracked players (!track) for the tracked panel — the flat list
// has no map position, only who and whether they're on. Same online/lastSeen
// semantics as groupsOf: flags ride the tracker's roster poll, lastSeen is
// in-memory (null until a poll catches them online after a restart).
function trackedOf(playerTracker) {
	if (!playerTracker || !playerTracker.tracked) return [];
	const out = [];
	playerTracker.tracked.forEach((info, bmId) => {
		out.push({
			bmId: String(bmId),
			name: info.lastName || info.trackedName || String(bmId),
			trackedName: info.trackedName || "",
			online: !!info.online,
			lastSeen: msOrNull(info.lastSeenAt),
		});
	});
	return out;
}

// The 2s push payload. null only when the bot itself is gone; missing
// sub-state (first team poll pending, feed not seeded) yields null fields the
// client renders as "waiting".
// The game server refusing this bot's Rust+ pairing (rustplus/pairingState.js).
// null while healthy. It gets its own snapshot field rather than riding the
// generic "no server info" emptiness because it is the one bot failure the USER
// can fix, and the only fix is re-pairing — so the page has to say that outright
// instead of showing a blank map and a shrug.
function pairingOf(bot) {
	const p = bot && bot.pairing;
	if (!p || !p.broken) return null;
	return {
		ok: false,
		error: p.error || null,
		since: p.since || null,
		detail: describePairing(p),
	};
}

function buildDashboardSnapshot(bot, now) {
	if (!bot) return null;
	const info = bot.serverInfo || null;
	const feed = bot.feed || null;
	return {
		now,
		pairing: pairingOf(bot),
		server: info
			? {
					name: info.name || null,
					mapSize: info.mapSize || null,
					wipeTime: secToMs(info.wipeTime),
					players: info.players || 0,
					maxPlayers: info.maxPlayers || 0,
					queuedPlayers: info.queuedPlayers || 0,
				}
			: null,
		mapVersion: mapVersionOf(info),
		team: teamOf(bot, now),
		events: eventsOf(feed),
		vendys: vendysOf(feed),
		groups: groupsOf(bot.groupTracker),
		trackedPlayers: trackedOf(bot.playerTracker),
		// In-game clock (lazy 60s getTime while watched). The client extrapolates
		// between pushes from dayLengthMinutes + fetchedAt.
		time: bot.gameTime || null,
		// Lazy device scan (60s while watched): null = no scan yet.
		switches: switchesOf(bot.deviceStates),
		deviceGroups: deviceGroupsOf(bot.deviceGroupsCache),
		tcs: tcsOf(bot.deviceStates, now),
	};
}

// Fetched once per page load (and again after a wipe): everything the map
// renderer needs that does NOT change tick-to-tick. null while feed.map is
// still pending (just after start/wipe) — the client retries.
function mapMetaOf(feed, serverInfo) {
	const map = feed && feed.map;
	if (!map || !serverInfo || !serverInfo.mapSize) return null;
	return {
		mapVersion: mapVersionOf(serverInfo),
		mapSize: serverInfo.mapSize,
		imageWidth: map.width,
		imageHeight: map.height,
		oceanMargin: map.oceanMargin || 0,
		background: map.background || null,
		monuments: (map.monuments || []).map((mo) => ({
			token: mo.token,
			x: mo.x,
			y: mo.y,
		})),
	};
}

module.exports = { buildDashboardSnapshot, mapVersionOf, mapMetaOf };
