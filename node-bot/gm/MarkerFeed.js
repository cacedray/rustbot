const {
	seedIds,
	diffMarkers,
	oilRigCalls,
	isIdReshuffle,
} = require("../rustplus/markerDiff.js");
const { isOffMap } = require("../rustplus/mapCoords.js");
const { makeLog } = require("../util/log.js");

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

	constructor(serverKey) {
		this.serverKey = serverKey;
		this.log = makeLog("feed").child(serverKey);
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
		this.map = null; // Rust+ map (monuments) for oil-call detection
		this.latestMarkers = null; // last snapshot, type-1 filtered (for !price/!find/!watch)
		this.initialized = false; // seed pass done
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
	}

	get size() {
		return this.subscribers.size;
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
		// World size is server-global; any subscriber's serverInfo will do.
		if (bot.serverInfo && bot.serverInfo.mapSize) {
			this.mapSize = bot.serverInfo.mapSize;
		}

		if (!this.map) {
			try {
				bot.rustplus.getMap((msg) => {
					const map = msg && msg.response && msg.response.map;
					if (map) this.map = map;
				});
			} catch (err) {
				/* map is only needed for oil calls; retry next tick */
			}
		}

		try {
			bot.rustplus.getMapMarkers((message) => this.handleMarkers(message));
		} catch (err) {
			this.log.warn("marker poll failed:", err.message);
		}
	}

	handleMarkers(message) {
		if (!message || !message.response || !message.response.mapMarkers) return;
		const markers = message.response.mapMarkers.markers || [];

		if (!this.initialized) {
			// Seed pass: adopt current ids (except heli/cargo, so in-progress events
			// still announce) without emitting anything.
			for (const id of seedIds(markers)) this.markerIds.add(id);
			this.initialized = true;
			this.latestMarkers = markers.filter((m) => m.type !== 1);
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
			this.latestMarkers = markers.filter((m) => m.type !== 1);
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
				}
				if (calls.small) {
					this.lastSmall = Date.now();
					this.emit({ kind: "small-called", marker });
				}
			}
		}

		if (heliMarker) this.heliMarker = heliMarker;
		if (cargoMarker) this.cargoMarker = cargoMarker;
		this.markerIds = nextIds;
		this.latestMarkers = markers.filter((m) => m.type !== 1);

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
