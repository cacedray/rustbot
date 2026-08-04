const {
	seedIds,
	diffMarkers,
	oilRigCalls,
	isIdReshuffle,
} = require("../rustplus/markerDiff.js");
const { isOffMap } = require("../rustplus/mapCoords.js");
const { mapImageCache } = require("./mapImageCache.js");
const { makeLog } = require("../util/log.js");
const { MARKERS_SHELVED } = require("../rustplus/shelvedCommands.js");

// Rust marker type 1 is a PLAYER — a team's live positions. This feed is SHARED
// by every bot on the game server, so a type-1 marker that reaches latestMarkers
// shows one team exactly where another team's members are standing.
const PLAYER_MARKER_TYPE = 1;

// ONE map-marker poller per GAME SERVER (key ip:port), shared by every bot on
// it. Before this, N bots on the same server each ran their own 1/s
// getMapMarkers loop and diffed the same server-global data N times.
//
// How sharing stays safe (two users on one server are in DIFFERENT teams):
//   * The feed polls through ONE delegate subscriber's socket. Rust+ marker
//     responses are server-global except type-1 player markers, which are the
//     DELEGATE'S team — so type 1 is filtered out of everything the feed
//     stores or hands to subscribers, and never produces events.
//   * The feed owns only server-global state (known ids, heli/cargo markers,
//     event timestamps, monuments). Everything team-flavored — the actual
//     chat announcements, death detection, watch lists — stays per bot: each
//     event fans out to every subscriber, which renders/announces itself.
//
// Lifecycle: created on first subscribe (BotManager.getMarkerFeed), ticks
// every TICK_MS while it has subscribers, survives individual bot reconnects
// (its id-set continuity prevents re-announcing an ongoing heli), and stops
// when the last subscriber unsubscribes. If the delegate's socket drops, the
// next tick just picks another connected subscriber.

class MarkerFeed {
	// 1.5s, not 1s: the game server refills a player's token bucket at 3/s and
	// the delegate bot pays for BOTH this poll and its own team poll — at 1s
	// each that idled at 67% of the sustained ceiling (apiLedger data,
	// 2026-07-19). 1.5s brings the pair down to ~44% with no visible lag.
	static TICK_MS = 1500;
	// Ocean vendys appear in a burst when the deep-sea event spawns. Collect
	// off-map vending appearances and flush this many ticks after the last one:
	// >= DEEPSEA_MIN_VENDYS together = one "deepsea" event instead of N
	// identical "New Vendy placed in Middle Left" lines (which the duplicate
	// filter half-swallowed anyway).
	static OFFMAP_VENDY_WINDOW_TICKS = 2;
	static DEEPSEA_MIN_VENDYS = 2;
	// Delayed "the loot is open now" announcements. Rust gives no event for
	// either — both are fixed timers off something we DO see:
	//   * an oil rig's locked crate unlocks ~15 min after the rig is called
	//     (clock starts at the CH47 marker, which is when we announce the call);
	//   * a downed heli's crates sit in the crash fire for ~5 min.
	static OIL_CRATE_UNLOCK_MS = 15 * 60 * 1000;
	static HELI_CRATE_BURN_MS = 5 * 60 * 1000;
	// A deadline only fires while a subscriber is connected. If we were dark
	// past it (bot offline, game server restarting) the news is stale — better
	// silent than "crate is now lootable" 20 minutes after it opened.
	static LOOT_GRACE_MS = 2 * 60 * 1000;
	// On-demand map JPEG (fetchMapImage): a getMap whose callback never fires
	// (socket died mid-request) must not hold the dashboard's image request
	// open forever — resolve null and let the client retry.
	static MAP_IMAGE_TIMEOUT_MS = 10 * 1000;
	// Floor on the gap between COLD map fetches for this game server. A hit in
	// mapImageCache never reaches this, so the only thing it throttles is a miss
	// that keeps missing — a caller looping without If-None-Match, or an image
	// that simply isn't arriving. Without it, one authenticated session could
	// spend 5 Rust+ tokens per request out of the bucket EVERY bot on this
	// server shares (readiness audit, 2026-07-27).
	static MAP_IMAGE_COOLDOWN_MS = 30 * 1000;
	// Cooldown after a fetch that FAILED. The 30s above exists to stop a client
	// looping on a cold cache from spending 5 tokens a go — but it was applied
	// to failures too, and the dashboard retries every 5s, so a single dropped
	// getMap bought a 30s window in which every retry was answered "no map"
	// instantly. That is most of the "why is the map taking so long" time: the
	// wait was our own backoff, not the game server. A failure only needs long
	// enough to avoid hammering a sick socket.
	static MAP_IMAGE_RETRY_MS = 6 * 1000;
	// Floor on the gap between GEOMETRY getMap attempts (monuments + the scalars
	// mapMeta needs). This used to retry on EVERY tick while `map` was unset —
	// 5 tokens and ~1MB every 1.5s, i.e. 3.3 tokens/s against a bucket of 25 that
	// refills at 3/s. On any server where the first getMap didn't land instantly
	// that was a death spiral: the storm drained the bucket, the drained bucket
	// starved getInfo (so the bot never learned its map size) AND starved the
	// getMap itself, so `map` stayed null and the next tick fired another one.
	// Observed live 2026-07-30: bucket 25 -> 0 in 8s, "getInfo returned no map
	// size after 8 attempts", dashboard map 404 forever. A timestamp (not an
	// in-flight flag) is the gate on purpose — it self-heals if a callback never
	// fires, which is exactly what happens when the socket is starved.
	static MAP_GEOMETRY_RETRY_MS = 15 * 1000;

	// opts.restore    — event state a previous process persisted (feedStateStore)
	// opts.onEventState — callback handed every changed event-state snapshot
	constructor(serverKey, opts = {}) {
		this.serverKey = serverKey;
		this.log = makeLog("feed").child(serverKey);
		this.onEventState = (opts && opts.onEventState) || null;
		this.lastPersistedFp = null; // change detector for maybePersistEventState
		// Restored in-flight event candidates — checked against what actually
		// still exists on the server at the seed pass (adoptRestoredEvents).
		this.restoredHeliMarker = null;
		this.restoredCargoMarker = null;
		this.restoredDeepseaIds = null;
		this.restoredDeepseaMarker = null;
		this.subscribers = new Set(); // RustPlusBot instances
		this.markerIds = new Set(); // known marker ids (all types, like the old per-bot set)
		this.heliMarker = null;
		this.cargoMarker = null;
		// Event history for !heli/!cargo/!small/!large and the status panel —
		// per SERVER now, so a bot started mid-event inherits it.
		this.lastHeli = 0;
		this.heliLeft = null;
		this.lastCargo = null;
		this.cargoLeft = null;
		this.lastLarge = null;
		this.lastSmall = null;
		this.map = null; // map geometry (monuments/width/height/oceanMargin) — oil calls + dashboard mapMeta
		this.mapImageFetch = null; // in-flight on-demand getMap for the JPEG (concurrent viewers share it)
		this.mapImageCooldownUntil = 0; // no cold JPEG fetch before this (MAP_IMAGE_COOLDOWN_MS)
		this.mapGeometryRetryAt = 0; // no geometry getMap before this (MAP_GEOMETRY_RETRY_MS)
		this.latestMarkers = null; // last snapshot, type-1 filtered (for !price/!find/!watch)
		this.initialized = false; // seed pass done
		// Whether tick() still asks the game server for map markers. OFF in
		// production since 2026-08-04 — see the comment in tick(). Per instance
		// rather than a module constant so the diff/event machinery below stays
		// end-to-end testable through tick() while the real poll is stopped.
		this.pollMarkers = !MARKERS_SHELVED;
		this.interval = null;
		this.delegateId = null; // botId that polled last (admin /stats)
		this.mapSize = null; // world size, read from the delegate's serverInfo (off-map checks)
		this.pendingOffMapVendys = []; // burst buffer for the deep-sea heuristic
		this.offMapVendyFlushIn = 0;
		// An OPEN deep-sea event: the ids of the machines that ARE the event
		// (null = none open) + the marker the spawn was announced with, so the
		// close can name the same sector. Their collective despawn = the close.
		this.deepseaIds = null;
		this.deepseaMarker = null;
		// Scheduled loot announcements: [{ kind, due }] (see scheduleLoot).
		this.pendingLoot = [];
		// Crash site of the last heli SHOT DOWN: { x, y, at }. The dashboard
		// draws it for a while after the kill — Rust drops the marker the moment
		// the heli dies, so without this the spot is simply lost.
		this.heliDown = null;
		if (opts && opts.restore) this.restoreEventState(opts.restore);
	}

	// --- Event-state persistence (survives node restarts/redeploys) ---
	//
	// A restart used to reset every answer to "hasnt been seen yet" and
	// re-announce any heli/cargo still in the air. The store (feedStateStore)
	// keeps the history; these three methods are the feed's side of it.

	restoreEventState(state) {
		if (!state || typeof state !== "object") return;
		const asMs = (v) => (Number.isFinite(v) && v > 0 ? v : null);
		this.lastHeli = asMs(state.lastHeli) || 0;
		this.heliLeft = asMs(state.heliLeft);
		this.lastCargo = asMs(state.lastCargo);
		this.cargoLeft = asMs(state.cargoLeft);
		this.lastLarge = asMs(state.lastLarge);
		this.lastSmall = asMs(state.lastSmall);
		this.heliDown =
			state.heliDown && asMs(state.heliDown.at) ? state.heliDown : null;
		// In-flight candidates wait for the seed pass — whether they still exist
		// is only knowable once the first marker snapshot arrives.
		this.restoredHeliMarker = state.heliMarker || null;
		this.restoredCargoMarker = state.cargoMarker || null;
		this.restoredDeepseaIds = Array.isArray(state.deepseaIds)
			? state.deepseaIds
			: null;
		this.restoredDeepseaMarker = state.deepseaMarker || null;
		// Armed loot timers keep their absolute deadlines. Ones the downtime
		// overran stay only if still inside the grace window — firePendingLoot
		// applies the same cut, this just avoids restoring known-dead entries.
		const now = Date.now();
		for (const p of Array.isArray(state.pendingLoot) ? state.pendingLoot : []) {
			if (p && p.kind && Number.isFinite(p.due) && now <= p.due + MarkerFeed.LOOT_GRACE_MS) {
				this.pendingLoot.push({ kind: p.kind, due: p.due });
			}
		}
		if (this.pendingLoot.length > 0) {
			this.log.info(
				`restored ${this.pendingLoot.length} armed loot timer(s) from the previous process`,
			);
		}
	}

	// Seed-pass half of the restore: a restart doesn't end an in-flight event.
	// If the restored heli/cargo/deepsea ids still exist on the server, adopt
	// them silently instead of letting the diff re-announce what the team
	// already heard; if they're gone, the event ended while we were dark — we
	// can't know when, so nothing is said (and no "down"/"left" is invented).
	adoptRestoredEvents(markers) {
		const byId = new Map(markers.map((m) => [m.id, m]));
		if (this.restoredHeliMarker && byId.has(this.restoredHeliMarker.id)) {
			this.heliMarker = byId.get(this.restoredHeliMarker.id);
			this.markerIds.add(this.heliMarker.id); // seedIds skipped heli ids
			this.log.info("adopted in-flight heli from restored state (no re-announce)");
		}
		if (this.restoredCargoMarker && byId.has(this.restoredCargoMarker.id)) {
			this.cargoMarker = byId.get(this.restoredCargoMarker.id);
			this.markerIds.add(this.cargoMarker.id);
			this.log.info("adopted cargo from restored state (no re-announce)");
		}
		if (this.restoredDeepseaIds) {
			const alive = this.restoredDeepseaIds.filter((id) => byId.has(id));
			if (alive.length > 0) {
				this.deepseaIds = new Set(alive);
				this.deepseaMarker = this.restoredDeepseaMarker;
			}
		}
		this.restoredHeliMarker = null;
		this.restoredCargoMarker = null;
		this.restoredDeepseaIds = null;
		this.restoredDeepseaMarker = null;
	}

	serializeEventState() {
		const slim = (m) => (m ? { id: m.id, x: m.x, y: m.y } : null);
		return {
			lastHeli: this.lastHeli,
			heliLeft: this.heliLeft,
			lastCargo: this.lastCargo,
			cargoLeft: this.cargoLeft,
			lastLarge: this.lastLarge,
			lastSmall: this.lastSmall,
			heliDown: this.heliDown,
			heliMarker: slim(this.heliMarker),
			cargoMarker: slim(this.cargoMarker),
			deepseaIds: this.deepseaIds ? [...this.deepseaIds] : null,
			deepseaMarker: slim(this.deepseaMarker),
			pendingLoot: this.pendingLoot,
			savedAt: Date.now(),
		};
	}

	// Persist when — and only when — something history-shaped changed. The
	// fingerprint tracks ids and timestamps, NOT live positions: a flying heli
	// moves every tick, and its path is not history worth an fsync each 1.5s.
	maybePersistEventState() {
		if (!this.onEventState) return;
		const fp = [
			this.lastHeli,
			this.heliLeft,
			this.lastCargo,
			this.cargoLeft,
			this.lastLarge,
			this.lastSmall,
			this.heliDown && this.heliDown.at,
			this.heliMarker && this.heliMarker.id,
			this.cargoMarker && this.cargoMarker.id,
			this.deepseaIds ? [...this.deepseaIds].join("+") : "",
			this.pendingLoot.map((p) => `${p.kind}@${p.due}`).join("+"),
		].join("|");
		if (fp === this.lastPersistedFp) return;
		this.lastPersistedFp = fp;
		try {
			this.onEventState(this.serializeEventState());
		} catch (err) {
			this.log.warn("persisting feed event state failed:", err.message);
		}
	}

	get size() {
		return this.subscribers.size;
	}

	// The ONE place latestMarkers is written.
	//
	// The type-1 strip was hand-written at three separate call sites (seed pass,
	// id-reshuffle path, normal path). Every one of them had to remember it, and
	// a single missed copy leaks one team's live player positions to every other
	// team on the same game server — this snapshot is what !price/!find/!watch
	// and the live dashboard read. One copy is one place to get right.
	setLatestMarkers(markers) {
		this.latestMarkers = (markers || []).filter(
			(m) => m && m.type !== PLAYER_MARKER_TYPE,
		);
	}

	subscribe(bot) {
		this.subscribers.add(bot);
		if (!this.interval) {
			this.interval = setInterval(() => this.tick(), MarkerFeed.TICK_MS);
			if (this.interval.unref) this.interval.unref();
		}
	}

	unsubscribe(bot) {
		this.subscribers.delete(bot);
		if (this.subscribers.size === 0) this.stop();
	}

	stop() {
		if (this.interval) {
			clearInterval(this.interval);
			this.interval = null;
		}
		this.pendingLoot = []; // nobody left to announce to
	}

	// Map wipe: the map and every marker id are new, so all event history is
	// pre-wipe garbage ("Last heli spawned 120 minutes ago" about a map that no
	// longer exists). Drop everything and re-seed silently on the next tick —
	// !heli/!cargo answer "hasnt been seen yet" again — and refetch the map
	// (monuments moved, oil-call detection needs the new ones). Idempotent:
	// every bot on the server detects the same wipe and may call this.
	resetForWipe() {
		this.markerIds = new Set();
		this.heliMarker = null;
		this.cargoMarker = null;
		this.lastHeli = 0;
		this.heliLeft = null;
		this.lastCargo = null;
		this.cargoLeft = null;
		this.lastLarge = null;
		this.lastSmall = null;
		this.map = null;
		this.latestMarkers = null;
		this.initialized = false;
		this.mapSize = null; // may change with the new map — re-read from the delegate
		this.pendingOffMapVendys = [];
		this.offMapVendyFlushIn = 0;
		this.deepseaIds = null; // wipe kills the event with the map — no close line
		this.deepseaMarker = null;
		this.pendingLoot = []; // the crate/heli those timers belonged to is gone
		this.heliDown = null; // that wreck was on the old map
		// Restored-but-unadopted candidates are pre-wipe garbage too.
		this.restoredHeliMarker = null;
		this.restoredCargoMarker = null;
		this.restoredDeepseaIds = null;
		this.restoredDeepseaMarker = null;
		// Persist the CLEARED state — otherwise the next restart would restore
		// pre-wipe history the wipe purge just announced away.
		this.maybePersistEventState();
	}

	// Arm a delayed announcement. One per kind: calling a rig again (or a second
	// heli going down) restarts that clock rather than queueing a second line.
	scheduleLoot(kind, delayMs) {
		this.pendingLoot = this.pendingLoot.filter((p) => p.kind !== kind);
		this.pendingLoot.push({ kind, due: Date.now() + delayMs });
	}

	// Fire every due announcement, dropping the ones we're too late for. Called
	// from tick(), so a game-server restart (or any stretch with no connected
	// bot) that outlasts the grace window silently swallows the timer instead of
	// announcing loot for a crate that restarted with the map.
	firePendingLoot(now) {
		if (this.pendingLoot.length === 0) return;
		const still = [];
		for (const pending of this.pendingLoot) {
			if (now < pending.due) {
				still.push(pending);
			} else if (now <= pending.due + MarkerFeed.LOOT_GRACE_MS) {
				this.emit({ kind: pending.kind });
			}
		}
		this.pendingLoot = still;
	}

	// Any subscriber with a live socket can read the server-global markers.
	pickDelegate() {
		for (const bot of this.subscribers) {
			if (bot.rustplus && bot.rustplus.websocket && bot.rustplus.isConnected()) {
				return bot;
			}
		}
		return null;
	}

	tick() {
		const bot = this.pickDelegate();
		if (!bot) return; // nobody connected — resume when a socket is back
		this.delegateId = bot.botId;
		this.firePendingLoot(Date.now());
		// Loot timers firing/expiring is a state change even when the marker
		// response never lands (a mute server mustn't leave dead timers on disk).
		this.maybePersistEventState();
		// World size is server-global; any subscriber's serverInfo will do.
		if (bot.serverInfo && bot.serverInfo.mapSize) {
			this.mapSize = bot.serverInfo.mapSize;
		}

		// Rate-limited: see MAP_GEOMETRY_RETRY_MS. The gate is armed BEFORE the
		// call so a request that never answers still costs only one attempt.
		//
		// Skipped while an on-demand image fetch is already in flight: that is the
		// SAME getMap (one AppMap response carries both the jpg and the monuments,
		// and its handler calls retainMapGeometry too). Without this check a
		// dashboard opening on a cold server fired two 5-token getMap calls at
		// once — 10 of a 25-token bucket, for one answer.
		if (
			!this.map &&
			!this.mapImageFetch &&
			Date.now() >= this.mapGeometryRetryAt
		) {
			this.mapGeometryRetryAt = Date.now() + MarkerFeed.MAP_GEOMETRY_RETRY_MS;
			try {
				bot.rustplus.getMap((msg) => {
					const map = msg && msg.response && msg.response.map;
					if (map) this.retainMapGeometry(map);
				});
			} catch (err) {
				/* map is only needed for oil calls + mapMeta; retried on the gate */
			}
		}

		// THE MARKER POLL IS STOPPED. Rust+ no longer sends vending or event map
		// markers (rust_reboot/main #159958), measured empty on three consecutive
		// polls against a live server on 2026-08-04 while the world held fourteen
		// NPC vending machines. Every response would be an empty list.
		//
		// This was the single largest standing cost in the bot: one call every
		// 1.5s is ~40 tokens/min of the GAME SERVER's ~180/min per-player budget,
		// per game server, forever, for no data at all.
		//
		// The tick itself keeps running because the getMap geometry retry above
		// rides it, and that is still live: monuments, map dimensions and the
		// background colour all still arrive. Once `this.map` is set the tick
		// makes no Rust+ call whatsoever. handleMarkers, the diff logic and the
		// event state are all untouched, so un-shelving is this guard alone.
		if (!this.pollMarkers) return;
		try {
			bot.rustplus.getMapMarkers((message) => this.handleMarkers(message));
		} catch (err) {
			this.log.warn("marker poll failed:", err.message);
		}
	}

	// Keep the SMALL fields off an AppMap response: monuments (oil-call
	// detection) plus the geometry the dashboard's mapMeta needs to place them
	// (width/height/oceanMargin/background — a handful of scalars). The ~1MB
	// jpgImage is deliberately dropped: holding it per game server was a
	// gigabyte of idle heap at 1,000 servers. The dashboard fetches the JPEG
	// on demand instead (fetchMapImage) and browsers cache it against the
	// wipe-fingerprint ETag, so that fetch is a cold-cache event, not a poll.
	retainMapGeometry(map) {
		this.map = {
			monuments: map.monuments,
			width: map.width,
			height: map.height,
			oceanMargin: map.oceanMargin,
			background: map.background,
		};
	}

	// The map JPEG for the live dashboard. Three gates in front of the game
	// server, cheapest first:
	//
	//   1. the shared mapImageCache, keyed by WIPE FINGERPRINT — the image only
	//      changes on wipe, so every viewer after the first is free, including
	//      one that never sends If-None-Match;
	//   2. the in-flight slot, so concurrent viewers share one request;
	//   3. a cold-fetch cooldown, so a miss that keeps missing still costs at
	//      most one getMap per MAP_IMAGE_COOLDOWN_MS for this game server.
	//
	// Only this path populates the cache — the feed's own geometry getMap in
	// tick() deliberately does not, or every server that merely EXISTS would
	// hold a megabyte again (see mapImageCache.js). Resolves null (route answers
	// 404, client retries) when nothing is connected, the fetch is cooling down,
	// or the response never lands.
	//
	// `version` is the wipe fingerprint from the caller's serverInfo; without
	// one (serverInfo not landed yet) the fetch still works, just uncached.
	// `delegate` lets a caller supply the socket to ask. A HIBERNATING bot has
	// released its feed subscription (so pickDelegate finds nobody) but its
	// websocket is still connected — without this it could never serve the
	// dashboard its map, which is precisely when someone is looking at it.
	fetchMapImage(version, delegate) {
		const key = version ? `${this.serverKey}|${version}` : null;
		const cached = mapImageCache.get(key);
		if (cached) return Promise.resolve(cached);
		if (this.mapImageFetch) return this.mapImageFetch;
		// The `.websocket` check is NOT redundant: isConnected() reads
		// this.websocket.readyState with no null guard, and initConnection assigns
		// a fresh RustPlus whose socket is only created later inside connect().
		// Every dial re-opens that window, so without this a map request landing
		// mid-reconnect throws TypeError -> 500 -> a bodyless 502 at the browser.
		// pickDelegate has always had the guard; this call site was missing it.
		const usable =
			delegate &&
			delegate.rustplus &&
			delegate.rustplus.websocket &&
			delegate.rustplus.isConnected()
				? delegate
				: null;
		const bot = usable || this.pickDelegate();
		if (!bot) return Promise.resolve(null);
		const now = Date.now();
		if (now < this.mapImageCooldownUntil) return Promise.resolve(null);
		// Armed BEFORE the request, not after it: a fetch that hangs for the full
		// 10s timeout must not let a caller queue another one behind it.
		this.mapImageCooldownUntil = now + MarkerFeed.MAP_IMAGE_COOLDOWN_MS;
		this.mapImageFetch = new Promise((resolve) => {
			const timer = setTimeout(
				() => resolve(null),
				MarkerFeed.MAP_IMAGE_TIMEOUT_MS,
			);
			try {
				bot.rustplus.getMap((msg) => {
					clearTimeout(timer);
					const map = msg && msg.response && msg.response.map;
					// Refresh the retained geometry while the full response is here
					// (covers a bot that started from restored state pre-getMap).
					if (map) this.retainMapGeometry(map);
					resolve(
						map && map.jpgImage && map.jpgImage.length
							? Buffer.from(map.jpgImage)
							: null,
					);
				});
			} catch (err) {
				clearTimeout(timer);
				resolve(null);
			}
		})
			.then((jpg) => {
				if (jpg) {
					mapImageCache.set(key, jpg);
				} else {
					// It failed, so the long cooldown is the wrong penalty — it would
					// answer every dashboard retry "no map" for half a minute. Drop to
					// the short retry so recovery is quick, while still not hammering.
					this.mapImageCooldownUntil = Date.now() + MarkerFeed.MAP_IMAGE_RETRY_MS;
					this.log.warn(
						"on-demand map fetch returned no image (socket stalled or server did not answer getMap)",
					);
				}
				return jpg;
			})
			.finally(() => {
				this.mapImageFetch = null;
			});
		return this.mapImageFetch;
	}

	handleMarkers(message) {
		if (!message || !message.response || !message.response.mapMarkers) return;
		const markers = message.response.mapMarkers.markers || [];

		if (!this.initialized) {
			// Seed pass: adopt current ids (except heli/cargo, so in-progress events
			// still announce) without emitting anything. Events the PREVIOUS process
			// already announced are adopted from the restored state instead.
			for (const id of seedIds(markers)) this.markerIds.add(id);
			this.adoptRestoredEvents(markers);
			this.initialized = true;
			this.setLatestMarkers(markers);
			this.maybePersistEventState();
			return;
		}

		const { events, nextIds, heliMarker, cargoMarker } = diffMarkers(
			this.markerIds,
			markers,
		);

		// Server restart: every entity came back under a new network id, so the
		// diff claims the whole map's vending machines were "just placed". Adopt
		// the new ids silently — exactly like a seed pass. A heli/cargo that the
		// restart removed is swallowed too (nobody shot it down / it didn't
		// leave), and each bot re-keys its !watch seen-set (keyed by marker id).
		if (isIdReshuffle(this.markerIds, nextIds, events)) {
			this.log.info(
				`marker ids reshuffled (server restart) - re-seeded ${nextIds.size} ids silently`,
			);
			this.markerIds = nextIds;
			this.heliMarker = heliMarker;
			this.cargoMarker = cargoMarker;
			this.setLatestMarkers(markers);
			this.pendingOffMapVendys = [];
			this.offMapVendyFlushIn = 0;
			// An open deep-sea event got re-keyed with everything else. Its
			// machines are exactly the current ocean vendys — adopt those ids; if
			// there are none, the event ended during the restart (close it now).
			// Without a mapSize we can't tell ocean from land: drop it silently
			// rather than risk a false "closed".
			if (this.deepseaIds) {
				const ocean = this.mapSize
					? markers.filter((m) => m.type === 3 && isOffMap(m, this.mapSize))
					: null;
				if (ocean && ocean.length > 0) {
					this.deepseaIds = new Set(ocean.map((m) => m.id));
				} else {
					const marker = this.deepseaMarker;
					this.deepseaIds = null;
					this.deepseaMarker = null;
					if (ocean) this.emit({ kind: "deepsea-gone", marker });
				}
			}
			for (const sub of [...this.subscribers]) {
				try {
					if (sub.onFeedReseed) sub.onFeedReseed(this.latestMarkers);
				} catch (err) {
					this.log.warn("onFeedReseed failed:", err.message);
				}
			}
			this.emit({ kind: "server-restart" });
			this.maybePersistEventState();
			return;
		}

		for (const { kind, marker } of events) {
			if (kind === "vending") {
				if (this.mapSize && isOffMap(marker, this.mapSize)) {
					// Ocean vendy: hold it for the deep-sea burst check below.
					this.pendingOffMapVendys.push(marker);
					this.offMapVendyFlushIn = MarkerFeed.OFFMAP_VENDY_WINDOW_TICKS;
				} else {
					this.emit({ kind: "vending", marker });
				}
			}
			if (kind === "heli") {
				this.heliLeft = null;
				this.lastHeli = Date.now();
				this.emit({ kind: "heli", marker });
			}
			if (kind === "cargo") {
				this.cargoLeft = null;
				this.lastCargo = Date.now();
				this.emit({ kind: "cargo", marker });
			}
			if (kind === "ch47") {
				const calls = oilRigCalls(this.map && this.map.monuments, marker);
				if (calls.large) {
					this.lastLarge = Date.now();
					this.emit({ kind: "large-called", marker });
					this.scheduleLoot("large-lootable", MarkerFeed.OIL_CRATE_UNLOCK_MS);
				}
				if (calls.small) {
					this.lastSmall = Date.now();
					this.emit({ kind: "small-called", marker });
					this.scheduleLoot("small-lootable", MarkerFeed.OIL_CRATE_UNLOCK_MS);
				}
			}
		}

		if (heliMarker) this.heliMarker = heliMarker;
		if (cargoMarker) this.cargoMarker = cargoMarker;
		this.markerIds = nextIds;
		this.setLatestMarkers(markers);

		// Per-bot watch checks before down/left announcements (original chat order).
		for (const sub of [...this.subscribers]) {
			try {
				sub.onFeedMarkers(this.latestMarkers);
			} catch (err) {
				this.log.warn("onFeedMarkers failed:", err.message);
			}
		}

		if (this.heliMarker && !this.markerIds.has(this.heliMarker.id)) {
			const gone = this.heliMarker;
			this.heliMarker = null;
			this.heliLeft = Date.now();
			this.emit({ kind: "heli-down", marker: gone });
			// Crates (and a crash site) only exist if it was SHOT DOWN. A heli
			// that timed out flies off the map edge and despawns whole — nothing
			// to loot, nothing on the ground. Same test (and same unknown-mapSize
			// default: "it was killed") the subscribers use to word the down
			// message, so the two can't contradict each other.
			const despawned = !!(this.mapSize && isOffMap(gone, this.mapSize));
			if (!despawned) {
				this.scheduleLoot("heli-lootable", MarkerFeed.HELI_CRATE_BURN_MS);
				// Where it fell. The marker is gone from Rust's own map the
				// instant it dies, so this is the only record of the spot.
				this.heliDown = { x: gone.x, y: gone.y, at: Date.now() };
			}
		}
		if (this.cargoMarker && !this.markerIds.has(this.cargoMarker.id)) {
			this.cargoMarker = null;
			this.cargoLeft = Date.now();
			this.emit({ kind: "cargo-left" });
		}

		// Deep-sea close: the event is over when ALL of its machines are gone
		// (they despawn together; a partial read never has fewer markers).
		if (this.deepseaIds) {
			let remaining = 0;
			for (const id of this.deepseaIds) {
				if (this.markerIds.has(id)) remaining++;
			}
			if (remaining === 0) {
				const marker = this.deepseaMarker;
				this.deepseaIds = null;
				this.deepseaMarker = null;
				this.emit({ kind: "deepsea-gone", marker });
			}
		}

		this.flushOffMapVendys();
		this.maybePersistEventState();
	}

	// Deep-sea heuristic: several new vending machines far off the map edge
	// within a tick or two = the deep-sea event spawning, announced ONCE. A lone
	// ocean vendy still announces as a normal vendy (just a window later).
	flushOffMapVendys() {
		if (this.pendingOffMapVendys.length === 0) return;
		if (--this.offMapVendyFlushIn > 0) return;
		const pending = this.pendingOffMapVendys;
		this.pendingOffMapVendys = [];
		if (pending.length >= MarkerFeed.DEEPSEA_MIN_VENDYS) {
			// Remember which machines ARE the event so their collective despawn
			// can announce the close. A late burst while one is already open just
			// extends it — the spawn was announced once.
			if (!this.deepseaIds) {
				this.deepseaIds = new Set();
				this.deepseaMarker = pending[0];
				this.emit({ kind: "deepsea", marker: pending[0] });
			}
			for (const marker of pending) this.deepseaIds.add(marker.id);
		} else {
			for (const marker of pending) this.emit({ kind: "vending", marker });
		}
	}

	// Fan an event out to every subscriber — each bot announces to ITS OWN team
	// chat. One bot's failure must not starve the others.
	emit(event) {
		for (const sub of [...this.subscribers]) {
			try {
				sub.onFeedEvent(event);
			} catch (err) {
				this.log.warn("onFeedEvent failed:", err.message);
			}
		}
	}
}

module.exports = MarkerFeed;
