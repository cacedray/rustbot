const { seedIds, diffMarkers, oilRigCalls } = require("../rustplus/markerDiff.js");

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
// every second while it has subscribers, survives individual bot reconnects
// (its id-set continuity prevents re-announcing an ongoing heli), and stops
// when the last subscriber unsubscribes. If the delegate's socket drops, the
// next tick just picks another connected subscriber.

class MarkerFeed {
	static TICK_MS = 1000;

	constructor(serverKey) {
		this.serverKey = serverKey;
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
			console.log(`[feed ${this.serverKey}] marker poll failed:`, err.message);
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

		for (const { kind, marker } of events) {
			if (kind === "vending") this.emit({ kind: "vending", marker });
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
				console.log(`[feed ${this.serverKey}] onFeedMarkers failed:`, err.message);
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
	}

	// Fan an event out to every subscriber — each bot announces to ITS OWN team
	// chat. One bot's failure must not starve the others.
	emit(event) {
		for (const sub of [...this.subscribers]) {
			try {
				sub.onFeedEvent(event);
			} catch (err) {
				console.log(`[feed ${this.serverKey}] onFeedEvent failed:`, err.message);
			}
		}
	}
}

module.exports = MarkerFeed;
