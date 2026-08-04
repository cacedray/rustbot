const { test } = require("node:test");
const assert = require("node:assert/strict");
const MapFeed = require("./MapFeed.js");
const { mapImageCache } = require("./mapImageCache.js");

// Fake RustPlusBot subscribers. The feed only ever asks them for getMap.
function fakeBot(id, monuments) {
	const bot = {
		botId: id,
		connected: true,
		serverInfo: { mapSize: 3000 },
	};
	bot.rustplus = {
		websocket: {},
		isConnected: () => bot.connected,
		getMap: (cb) => cb({ response: { map: { monuments: monuments || [] } } }),
	};
	return bot;
}

function makeFeed() {
	const feed = new MapFeed("1.2.3.4:28082");
	// Tests drive tick() manually — never let the real interval race them.
	feed.subscribeQuiet = (bot) => feed.subscribers.add(bot);
	return feed;
}

function mapResponse(overrides = {}) {
	return {
		response: {
			map: {
				monuments: [{ token: "harbor", x: 1, y: 2 }],
				width: 1465,
				height: 1465,
				oceanMargin: 500,
				background: "#0b3b4a",
				jpgImage: Buffer.from("jpegbytes"),
				...overrides,
			},
		},
	};
}

test("tick retains map geometry for mapMeta but NEVER the jpg", () => {
	const a = fakeBot("A");
	a.rustplus.getMap = (cb) => cb(mapResponse());
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	feed.tick();

	assert.deepEqual(feed.map, {
		monuments: [{ token: "harbor", x: 1, y: 2 }],
		width: 1465,
		height: 1465,
		oceanMargin: 500,
		background: "#0b3b4a",
	});
	assert.equal("jpgImage" in feed.map, false, "the ~1MB image is not retained");
});

test("tick makes no Rust+ call at all once the geometry has landed", () => {
	const bot = fakeBot("A", [{ token: "airfield", x: 1, y: 2 }]);
	let calls = 0;
	const inner = bot.rustplus.getMap;
	bot.rustplus.getMap = (cb) => {
		calls++;
		inner(cb);
	};
	const feed = makeFeed();
	feed.subscribeQuiet(bot);

	feed.tick();
	assert.equal(calls, 1);
	assert.ok(feed.map, "geometry retained on the first answer");
	for (let i = 0; i < 5; i++) feed.tick();
	assert.equal(calls, 1, "never asked again once we have it");
});

// --- map geometry fetch: the 2026-07-30 token-bucket death spiral ---
//
// tick() used to fire a getMap (5 tokens + ~1MB) on EVERY tick while `map` was
// unset. On a server where the first one didn't land, that storm drained the
// 25-token bucket in ~8s, starved getInfo (no map size, so no mapVersion, so a
// permanent 404 on the dashboard map) and starved the getMap itself — so `map`
// stayed null and the next tick fired another. It never recovered.
test("geometry getMap is rate-limited when it never answers (no token storm)", () => {
	const bot = fakeBot("A");
	bot.mapCalls = 0;
	bot.rustplus.getMap = () => {
		bot.mapCalls++;
	};
	const feed = makeFeed();
	feed.subscribeQuiet(bot);

	for (let i = 0; i < 20; i++) feed.tick(); // 20 ticks = 30s of real time
	assert.equal(bot.mapCalls, 1, "one attempt, not one per tick");

	// Once the retry gate lapses, exactly one more attempt is allowed.
	feed.mapGeometryRetryAt = 0;
	feed.tick();
	feed.tick();
	assert.equal(bot.mapCalls, 2, "gate re-arms after each attempt");
});

test("a wipe drops the geometry so the new map is refetched", () => {
	const bot = fakeBot("A");
	let calls = 0;
	bot.rustplus.getMap = (cb) => {
		calls++;
		cb(mapResponse());
	};
	const feed = makeFeed();
	feed.subscribeQuiet(bot);

	feed.tick();
	assert.equal(calls, 1);
	feed.resetForWipe();
	assert.equal(feed.map, null);
	feed.tick();
	assert.equal(calls, 2, "the post-wipe monuments are genuinely refetched");
});

test("fetchMapImage: concurrent viewers share ONE getMap, both get the jpg", async () => {
	const a = fakeBot("A");
	let getMapCalls = 0;
	let pending = null;
	a.rustplus.getMap = (cb) => {
		getMapCalls++;
		pending = cb;
	};
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	const p1 = feed.fetchMapImage();
	const p2 = feed.fetchMapImage();
	pending(mapResponse());
	const [jpg1, jpg2] = await Promise.all([p1, p2]);

	assert.equal(getMapCalls, 1, "in-flight request is shared");
	assert.equal(jpg1.toString(), "jpegbytes");
	assert.equal(jpg2.toString(), "jpegbytes");
	assert.equal(feed.mapImageFetch, null, "in-flight slot cleared for the next fetch");
	assert.equal(feed.map.width, 1465, "geometry refreshed as a side effect");
});

test("fetchMapImage: no connected subscriber resolves null", async () => {
	const a = fakeBot("A");
	a.connected = false;
	const feed = makeFeed();
	feed.subscribeQuiet(a);
	assert.equal(await feed.fetchMapImage(), null);
});

test("fetchMapImage: a callback that never fires times out to null", async () => {
	const a = fakeBot("A");
	a.rustplus.getMap = () => {}; // socket died mid-request — no callback, ever
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	const saved = MapFeed.MAP_IMAGE_TIMEOUT_MS;
	MapFeed.MAP_IMAGE_TIMEOUT_MS = 20;
	try {
		assert.equal(await feed.fetchMapImage(), null);
		assert.equal(feed.mapImageFetch, null, "a timed-out fetch doesn't wedge the slot");
	} finally {
		MapFeed.MAP_IMAGE_TIMEOUT_MS = saved;
	}
});

test("fetchMapImage: response without a jpg resolves null (route 404s, client retries)", async () => {
	const a = fakeBot("A");
	a.rustplus.getMap = (cb) => cb(mapResponse({ jpgImage: Buffer.alloc(0) }));
	const feed = makeFeed();
	feed.subscribeQuiet(a);
	assert.equal(await feed.fetchMapImage(), null);
});

// --- map JPEG: per-wipe cache + cold-fetch cooldown (readiness audit
// 2026-07-27: "any logged-in user can drain the Rust+ budget for a whole game
// server" — a cold getMap costs 5 tokens and a client that omits If-None-Match
// in a loop paid them over and over) ---

// Every feed in this file shares one serverKey, and the cache is process-wide —
// so a version string per test keeps them from reading each other's entries.
function countingMapBot(id) {
	const bot = fakeBot(id);
	bot.getMapCalls = 0;
	bot.rustplus.getMap = (cb) => {
		bot.getMapCalls++;
		cb(mapResponse());
	};
	return bot;
}

test("fetchMapImage: the second viewer is served from the cache, no getMap", async () => {
	mapImageCache.clear();
	const a = countingMapBot("A");
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	const first = await feed.fetchMapImage("seed1:3000:1000");
	const second = await feed.fetchMapImage("seed1:3000:1000");

	assert.equal(a.getMapCalls, 1, "only the cold fetch reached the game server");
	assert.equal(first.toString(), "jpegbytes");
	assert.equal(second.toString(), "jpegbytes");
	// A cached answer must not be gated by the cooldown — otherwise ordinary
	// viewers would 404 for 30s after anyone else loaded the page.
	feed.mapImageCooldownUntil = Date.now() + 60_000;
	assert.equal((await feed.fetchMapImage("seed1:3000:1000")).toString(), "jpegbytes");
});

test("fetchMapImage: a wipe changes the fingerprint and refetches", async () => {
	mapImageCache.clear();
	const a = countingMapBot("A");
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	await feed.fetchMapImage("seed2:3000:1000");
	feed.mapImageCooldownUntil = 0; // the wipe's server restart is minutes later
	await feed.fetchMapImage("seed2:3000:2000"); // new wipeTime = new map

	assert.equal(a.getMapCalls, 2, "the post-wipe map is genuinely refetched");
});

test("fetchMapImage: a miss that keeps missing costs ONE getMap per cooldown", async () => {
	mapImageCache.clear();
	const a = fakeBot("A");
	let calls = 0;
	// The server answers, but with no image — nothing to cache, so without the
	// cooldown every retry in the loop would be another 5 tokens.
	a.rustplus.getMap = (cb) => {
		calls++;
		cb(mapResponse({ jpgImage: Buffer.alloc(0) }));
	};
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	assert.equal(await feed.fetchMapImage("seed3:3000:1000"), null);
	for (let i = 0; i < 20; i++) {
		assert.equal(await feed.fetchMapImage("seed3:3000:1000"), null);
	}
	assert.equal(calls, 1, "20 further requests spent nothing");

	feed.mapImageCooldownUntil = 0; // window elapsed
	assert.equal(await feed.fetchMapImage("seed3:3000:1000"), null);
	assert.equal(calls, 2, "the next window allows exactly one more attempt");
});

test("fetchMapImage: the cooldown is armed before the request, not after", async () => {
	mapImageCache.clear();
	const a = fakeBot("A");
	a.rustplus.getMap = () => {}; // hangs until the timeout
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	const saved = MapFeed.MAP_IMAGE_TIMEOUT_MS;
	MapFeed.MAP_IMAGE_TIMEOUT_MS = 20;
	try {
		const pending = feed.fetchMapImage("seed4:3000:1000");
		assert.ok(feed.mapImageCooldownUntil > Date.now(), "armed while in flight");
		assert.equal(await pending, null);
	} finally {
		MapFeed.MAP_IMAGE_TIMEOUT_MS = saved;
	}
});

test("fetchMapImage: an explicit delegate serves a bot with no subscription", async () => {
	// The hibernating case: the bot released its feed subscription, so
	// pickDelegate() finds nobody, but its socket is still live.
	const bot = fakeBot("A");
	bot.rustplus.getMap = (cb) =>
		cb({ response: { map: { monuments: [], jpgImage: [1, 2, 3] } } });
	const feed = makeFeed(); // deliberately NO subscribers

	assert.equal(await feed.fetchMapImage(null), null, "no delegate -> no image");

	const jpg = await feed.fetchMapImage(null, bot);
	assert.ok(Buffer.isBuffer(jpg) && jpg.length === 3, "explicit delegate works");
	assert.ok(feed.map, "and the response also fills the geometry mapMeta needs");
});

test("fetchMapImage: a disconnected explicit delegate is refused", async () => {
	const bot = fakeBot("A");
	bot.connected = false;
	const feed = makeFeed();
	assert.equal(await feed.fetchMapImage(null, bot), null);
});

test("fetchMapImage: a delegate mid-reconnect (socket not built yet) does not throw", async () => {
	// initConnection assigns a fresh RustPlus whose `websocket` is only created
	// later inside connect(). isConnected() reads this.websocket.readyState with
	// no null guard, so a map request landing in that window used to throw
	// TypeError out of fetchMapImage -> 500 -> a bodyless 502 at the browser.
	const bot = fakeBot("A");
	bot.rustplus.websocket = undefined;
	bot.rustplus.isConnected = () => bot.rustplus.websocket.readyState === 1; // the real one
	const feed = makeFeed();
	assert.equal(await feed.fetchMapImage(null, bot), null, "refused, not thrown");
});

test("fetchMapImage: a failed fetch backs off briefly, not for the full cooldown", async () => {
	// The 30s cooldown is for SUCCESS (the cache serves it anyway). Applying it to
	// failures answered every 5s dashboard retry "no map" instantly for half a
	// minute, which was most of the perceived load time.
	const bot = fakeBot("A");
	bot.rustplus.getMap = (cb) => cb({ response: { map: {} } }); // answers, no jpg
	const feed = makeFeed();
	feed.subscribeQuiet(bot);
	assert.equal(await feed.fetchMapImage(null), null);
	const waited = feed.mapImageCooldownUntil - Date.now();
	assert.ok(
		waited <= MapFeed.MAP_IMAGE_RETRY_MS + 50,
		`failure backoff should be ~${MapFeed.MAP_IMAGE_RETRY_MS}ms, got ${waited}ms`,
	);
});

test("a subscribed feed stops its interval when the last subscriber leaves", () => {
	const bot = fakeBot("A");
	const feed = new MapFeed("k");
	feed.subscribe(bot);
	assert.ok(feed.interval, "polling while watched");
	feed.unsubscribe(bot);
	assert.equal(feed.interval, null, "and never after");
});
