const { mapImageCache } = require("./mapImageCache.js");
const { makeLog } = require("../util/log.js");

// ONE map fetcher per GAME SERVER (key ip:port), shared by every bot on it.
//
// It exists because map data is server-global: the monuments, the world
// dimensions and the JPEG are the same for every team on the server, so N bots
// asking for them separately is N times the Rust+ cost for one answer. The feed
// polls through ONE delegate subscriber's socket and hands the result to all of
// them.
//
// Lifecycle: created on first subscribe (BotManager.getMapFeed), ticks every
// TICK_MS while it has subscribers, and stops when the last one unsubscribes. If
// the delegate's socket drops, the next tick picks another connected subscriber.
//
// This used to also poll getMapMarkers every 1.5s for vending machines and
// events. Facepunch stopped sending those over Rust+ in rust_reboot/main
// #159958, measured empty against a live server on 2026-08-04, so the poll and
// everything hanging off it is gone. `getMap` is unaffected and still the source
// of the dashboard map.
class MapFeed {
	// How often a subscribed feed re-checks whether it still needs geometry. It
	// makes NO Rust+ call once `map` is set, so this is a cheap idle loop.
	static TICK_MS = 1500;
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

	constructor(serverKey) {
		this.serverKey = serverKey;
		this.log = makeLog("feed").child(serverKey);
		this.subscribers = new Set(); // RustPlusBot instances
		this.map = null; // map geometry (monuments/width/height/oceanMargin) — dashboard mapMeta
		this.mapImageFetch = null; // in-flight on-demand getMap for the JPEG (concurrent viewers share it)
		this.mapImageCooldownUntil = 0; // no cold JPEG fetch before this (MAP_IMAGE_COOLDOWN_MS)
		this.mapGeometryRetryAt = 0; // no geometry getMap before this (MAP_GEOMETRY_RETRY_MS)
		this.interval = null;
		this.delegateId = null; // botId that polled last (admin /stats)
		this.mapSize = null; // world size, read from the delegate's serverInfo
	}

	get size() {
		return this.subscribers.size;
	}

	subscribe(bot) {
		this.subscribers.add(bot);
		if (!this.interval) {
			this.interval = setInterval(() => this.tick(), MapFeed.TICK_MS);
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

	// Map wipe: the monuments moved and the JPEG is of a world that no longer
	// exists. Drop both and refetch on the next tick. Idempotent — every bot on
	// the server detects the same wipe and may call this.
	resetForWipe() {
		this.map = null;
		this.mapSize = null; // may change with the new map — re-read from the delegate
		this.mapGeometryRetryAt = 0;
	}

	// Any subscriber with a live socket can read the server-global map.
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
		if (this.map) return; // nothing left to ask for until the next wipe

		// Rate-limited: see MAP_GEOMETRY_RETRY_MS. The gate is armed BEFORE the
		// call so a request that never answers still costs only one attempt.
		//
		// Skipped while an on-demand image fetch is already in flight: that is the
		// SAME getMap (one AppMap response carries both the jpg and the monuments,
		// and its handler calls retainMapGeometry too). Without this check a
		// dashboard opening on a cold server fired two 5-token getMap calls at
		// once — 10 of a 25-token bucket, for one answer.
		if (this.mapImageFetch || Date.now() < this.mapGeometryRetryAt) return;
		this.mapGeometryRetryAt = Date.now() + MapFeed.MAP_GEOMETRY_RETRY_MS;
		try {
			bot.rustplus.getMap((msg) => {
				const map = msg && msg.response && msg.response.map;
				if (map) this.retainMapGeometry(map);
			});
		} catch (err) {
			/* geometry is only needed for mapMeta; retried on the gate */
		}
	}

	// Keep the SMALL fields off an AppMap response: monuments plus the geometry
	// the dashboard's mapMeta needs to place them (width/height/oceanMargin/
	// background — a handful of scalars). The ~1MB jpgImage is deliberately
	// dropped: holding it per game server was a gigabyte of idle heap at 1,000
	// servers. The dashboard fetches the JPEG on demand instead (fetchMapImage)
	// and browsers cache it against the wipe-fingerprint ETag, so that fetch is a
	// cold-cache event, not a poll.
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
		this.mapImageCooldownUntil = now + MapFeed.MAP_IMAGE_COOLDOWN_MS;
		this.mapImageFetch = new Promise((resolve) => {
			const timer = setTimeout(() => resolve(null), MapFeed.MAP_IMAGE_TIMEOUT_MS);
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
					this.mapImageCooldownUntil = Date.now() + MapFeed.MAP_IMAGE_RETRY_MS;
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
}

module.exports = MapFeed;
