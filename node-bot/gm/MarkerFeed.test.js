const { test } = require("node:test");
const assert = require("node:assert/strict");
const MarkerFeed = require("./MarkerFeed.js");

// Fake RustPlusBot subscribers around a mutable marker list. `markersRef` is a
// function so tests can swap the "server state" between ticks.
function fakeBot(id, markersRef, monuments) {
	const bot = {
		botId: id,
		connected: true,
		markerCalls: 0,
		events: [],
		feedMarkers: null,
		serverInfo: { mapSize: 3000 }, // feed reads mapSize for off-map checks
	};
	bot.rustplus = {
		websocket: {},
		isConnected: () => bot.connected,
		getMapMarkers: (cb) => {
			bot.markerCalls++;
			cb({ response: { mapMarkers: { markers: markersRef() } } });
		},
		getMap: (cb) =>
			cb({ response: { map: { monuments: monuments || [] } } }),
	};
	bot.onFeedEvent = (e) => bot.events.push(e);
	bot.onFeedMarkers = (m) => (bot.feedMarkers = m);
	return bot;
}

const vending = (id) => ({ id, type: 3, x: 100, y: 100 });
const heli = (id) => ({ id, type: 8, x: 500, y: 500 });
const player = (id) => ({ id, type: 1, x: 1, y: 1 });
const ch47 = (id, x, y) => ({ id, type: 4, x, y });

function makeFeed() {
	const feed = new MarkerFeed("1.2.3.4:28082");
	// Tests drive tick() manually — never let the real interval race them.
	feed.subscribeQuiet = (bot) => feed.subscribers.add(bot);
	// The real poll is STOPPED in production (Rust+ stopped sending markers, see
	// tick()), but the diff, event and persistence machinery underneath it is
	// unchanged and this suite is the only thing that proves it. Turn the poll
	// back on for the fake bot so those paths keep being exercised; the shelf
	// itself is covered by the last test in this file.
	feed.pollMarkers = true;
	return feed;
}

test("two bots on one server: ONE poll per tick, events fan out to BOTH", () => {
	let markers = [vending(1)];
	const a = fakeBot("A", () => markers);
	const b = fakeBot("B", () => markers);
	const feed = makeFeed();
	feed.subscribeQuiet(a);
	feed.subscribeQuiet(b);

	feed.tick(); // seed pass (id 1 known, no events)
	markers = [vending(1), vending(2)];
	feed.tick(); // real diff

	assert.equal(a.markerCalls + b.markerCalls, 2, "exactly one poll per tick, total");
	assert.equal(a.events.length, 1);
	assert.equal(b.events.length, 1);
	assert.equal(a.events[0].kind, "vending");
	assert.equal(a.events[0].marker.id, 2);
	assert.equal(feed.delegateId, "A");
});

test("delegate failover: disconnected delegate is skipped next tick", () => {
	let markers = [vending(1)];
	const a = fakeBot("A", () => markers);
	const b = fakeBot("B", () => markers);
	const feed = makeFeed();
	feed.subscribeQuiet(a);
	feed.subscribeQuiet(b);

	feed.tick(); // A seeds
	a.connected = false;
	markers = [vending(1), vending(2)];
	feed.tick(); // must fall over to B

	assert.equal(b.markerCalls, 1);
	assert.equal(feed.delegateId, "B");
	// Continuity: the id-set survived the delegate switch — only vendy 2 announced.
	assert.equal(b.events.length, 1);
	assert.equal(b.events[0].marker.id, 2);
});

test("nobody connected: tick is a no-op until a socket returns", () => {
	const markers = [vending(1)];
	const a = fakeBot("A", () => markers);
	a.connected = false;
	const feed = makeFeed();
	feed.subscribeQuiet(a);
	feed.tick();
	assert.equal(a.markerCalls, 0);
	a.connected = true;
	feed.tick();
	assert.equal(a.markerCalls, 1);
});

test("type-1 player markers are filtered from snapshots and never create events", () => {
	let markers = [vending(1), player(50)];
	const a = fakeBot("A", () => markers);
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	feed.tick(); // seed
	markers = [vending(1), player(51)]; // delegate's team changed — must stay invisible
	feed.tick();

	assert.equal(a.events.length, 0);
	assert.deepEqual(
		feed.latestMarkers.map((m) => m.id),
		[1],
	);
	assert.deepEqual(
		a.feedMarkers.map((m) => m.id),
		[1],
	);
});

test("heli in progress at startup still announces (seed excludes heli/cargo)", () => {
	const markers = [heli(9)];
	const a = fakeBot("A", () => markers);
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	feed.tick(); // seed — heli id NOT adopted
	feed.tick(); // heli reads as new -> spawn event
	assert.equal(a.events.length, 1);
	assert.equal(a.events[0].kind, "heli");
	assert.ok(feed.lastHeli > 0);
	assert.equal(feed.heliMarker.id, 9);
});

test("heli-down: vanished heli emits with its last marker and updates state", () => {
	let markers = [heli(9)];
	const a = fakeBot("A", () => markers);
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	feed.tick(); // seed
	feed.tick(); // spawn
	markers = [];
	feed.tick(); // down

	const down = a.events.find((e) => e.kind === "heli-down");
	assert.ok(down, "heli-down event emitted");
	assert.equal(down.marker.id, 9);
	assert.equal(feed.heliMarker, null);
	assert.ok(feed.heliLeft > 0);
});

test("CH47 near the large rig emits large-called using the shared map", () => {
	let markers = [];
	const monuments = [
		{ token: "large_oil_rig", x: 1000, y: 1000 },
		{ token: "oil_rig_small", x: 9000, y: 9000 },
	];
	const a = fakeBot("A", () => markers, monuments);
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	feed.tick(); // seed + map fetch
	markers = [ch47(70, 1200, 1000)];
	feed.tick();

	assert.deepEqual(
		a.events.map((e) => e.kind),
		["large-called"],
	);
	assert.ok(feed.lastLarge > 0);
	assert.equal(feed.lastSmall, null);
});

test("unsubscribe to zero stops the interval; one failing subscriber can't starve others", () => {
	let markers = [vending(1)];
	const a = fakeBot("A", () => markers);
	const b = fakeBot("B", () => markers);
	b.onFeedEvent = () => {
		throw new Error("boom");
	};
	const feed = new MarkerFeed("k");
	feed.pollMarkers = true; // see makeFeed(): the real poll is stopped
	feed.subscribe(a);
	feed.subscribe(b);
	assert.ok(feed.interval, "interval running with subscribers");

	feed.tick(); // seed
	markers = [vending(1), vending(2)];
	feed.tick();
	assert.equal(a.events.length, 1, "healthy subscriber still got the event");

	feed.unsubscribe(a);
	assert.ok(feed.interval, "still one subscriber left");
	feed.unsubscribe(b);
	assert.equal(feed.interval, null, "interval stopped at zero subscribers");
});

test("resetForWipe drops all event history and re-seeds the new map silently", () => {
	let markers = [vending(1)];
	const a = fakeBot("A", () => markers);
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	feed.tick(); // seed old map
	markers = [vending(1), heli(99)];
	feed.tick(); // heli spawns -> event state set
	assert.ok(feed.lastHeli > 0);
	assert.ok(feed.heliMarker);
	assert.ok(feed.map, "monuments fetched for the old map");

	// Map wipe: everything about the old map is garbage.
	feed.resetForWipe();
	assert.equal(feed.lastHeli, 0, "!heli answers 'hasnt been seen yet' again");
	assert.equal(feed.heliMarker, null);
	assert.equal(feed.heliLeft, null);
	assert.equal(feed.lastCargo, null);
	assert.equal(feed.cargoLeft, null);
	assert.equal(feed.lastLarge, null);
	assert.equal(feed.lastSmall, null);
	assert.equal(feed.map, null, "monuments refetched for the new map");
	assert.equal(feed.initialized, false);

	// New map already has vending machines: the first pass re-seeds silently.
	a.events.length = 0;
	markers = [vending(500), vending(501)];
	feed.tick();
	assert.deepEqual(a.events, [], "no announcements for pre-existing new-map markers");
	markers = [vending(500), vending(501), vending(502)];
	feed.tick();
	assert.equal(a.events.length, 1, "genuinely new markers announce again");
});

// --- server restart: every entity id is re-assigned (the vendy-spam bug) ---

const manyVendys = (n, base) =>
	Array.from({ length: n }, (_, i) => vending(base + i));

test("server-restart id reshuffle re-seeds silently instead of spamming vendys", () => {
	let markers = manyVendys(10, 1);
	const a = fakeBot("A", () => markers);
	const reseeds = [];
	a.onFeedReseed = (m) => reseeds.push(m);
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	feed.tick(); // seed
	// Restart: the same 10 machines come back under new network ids.
	markers = manyVendys(10, 101);
	feed.tick();

	assert.deepEqual(
		a.events.map((e) => e.kind),
		["server-restart"],
		"no vendy announcements, only the admin-log marker event",
	);
	assert.equal(reseeds.length, 1, "watch seen-set re-keyed once");

	// Continuity after the re-seed: a genuinely new vendy announces again.
	markers = [...markers, vending(999)];
	feed.tick();
	const vendings = a.events.filter((e) => e.kind === "vending");
	assert.equal(vendings.length, 1);
	assert.equal(vendings[0].marker.id, 999);
});

test("reshuffle swallows the heli restart-vanish (nobody shot it down)", () => {
	let markers = [...manyVendys(10, 1), heli(50)];
	const a = fakeBot("A", () => markers);
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	feed.tick(); // seed (heli excluded)
	feed.tick(); // heli announces as in-progress spawn
	assert.deepEqual(a.events.map((e) => e.kind), ["heli"]);
	a.events.length = 0;

	// Restart: vendys re-keyed, heli did not survive the reboot.
	markers = manyVendys(10, 101);
	feed.tick();

	assert.deepEqual(a.events.map((e) => e.kind), ["server-restart"]);
	assert.equal(feed.heliMarker, null, "gone heli adopted silently");
	assert.equal(feed.heliLeft, null, "not recorded as 'left' — the server reset");
	assert.ok(feed.lastHeli > 0, "spawn history survives the restart");
});

// --- deep-sea heuristic: bursts of ocean vendys coalesce into one event ---
const oceanVendy = (id, x, y) => ({ id, type: 3, x, y });

test("a burst of ocean vendys becomes ONE deepsea event, not N vendy lines", () => {
	let markers = [vending(1)];
	const a = fakeBot("A", () => markers);
	const feed = makeFeed();
	feed.subscribeQuiet(a);
	feed.tick(); // seed (also reads mapSize from the delegate)

	// Three new vending machines far off the map edge in the same tick.
	markers = [vending(1), oceanVendy(50, -400, 1500), oceanVendy(51, -420, 1600), oceanVendy(52, 3400, 900)];
	feed.tick();
	assert.deepEqual(a.events, [], "held for the burst window");
	feed.tick(); // window counting down
	feed.tick(); // flush
	assert.deepEqual(a.events.map((e) => e.kind), ["deepsea"]);
});

test("a burst spread over two ticks still coalesces into one deepsea", () => {
	let markers = [vending(1)];
	const a = fakeBot("A", () => markers);
	const feed = makeFeed();
	feed.subscribeQuiet(a);
	feed.tick(); // seed

	markers = [vending(1), oceanVendy(50, -400, 1500)];
	feed.tick();
	markers = [vending(1), oceanVendy(50, -400, 1500), oceanVendy(51, 3400, 900)];
	feed.tick(); // second ocean vendy extends the window
	feed.tick();
	feed.tick(); // flush
	assert.deepEqual(a.events.map((e) => e.kind), ["deepsea"]);
});

test("a lone ocean vendy still announces as a normal vendy (a window later)", () => {
	let markers = [vending(1)];
	const a = fakeBot("A", () => markers);
	const feed = makeFeed();
	feed.subscribeQuiet(a);
	feed.tick(); // seed

	markers = [vending(1), oceanVendy(50, -400, 1500)];
	feed.tick();
	feed.tick();
	feed.tick(); // flush
	assert.deepEqual(a.events.map((e) => e.kind), ["vending"]);
	assert.equal(a.events[0].marker.id, 50);
});

test("deepsea close: all event machines despawning announces ONE close", () => {
	let markers = [vending(1)];
	const a = fakeBot("A", () => markers);
	const feed = makeFeed();
	feed.subscribeQuiet(a);
	feed.tick(); // seed

	markers = [
		vending(1),
		oceanVendy(50, -400, 1500),
		oceanVendy(51, -420, 1600),
		oceanVendy(52, 3400, 900),
	];
	feed.tick(); // burst buffered
	feed.tick();
	feed.tick(); // flushed
	assert.deepEqual(a.events.map((e) => e.kind), ["deepsea"]);

	// Only some machines gone: the event is still open.
	markers = [vending(1), oceanVendy(50, -400, 1500)];
	feed.tick();
	assert.deepEqual(a.events.map((e) => e.kind), ["deepsea"]);

	// All gone: closed — once, with the spawn's sector marker.
	markers = [vending(1)];
	feed.tick();
	feed.tick();
	assert.deepEqual(a.events.map((e) => e.kind), ["deepsea", "deepsea-gone"]);
	assert.equal(a.events[1].marker.id, 50);
});

test("server-restart reshuffle re-keys an open deepsea instead of false-closing", () => {
	let markers = manyVendys(10, 1);
	const a = fakeBot("A", () => markers);
	const feed = makeFeed();
	feed.subscribeQuiet(a);
	feed.tick(); // seed

	markers = [...manyVendys(10, 1), oceanVendy(50, -400, 1500), oceanVendy(51, 3400, 900)];
	feed.tick(); // burst
	feed.tick();
	feed.tick(); // deepsea open
	a.events.length = 0;

	// Restart: everything re-keyed, the ocean machines survived under new ids.
	markers = [...manyVendys(10, 101), oceanVendy(150, -400, 1500), oceanVendy(151, 3400, 900)];
	feed.tick();
	assert.deepEqual(a.events.map((e) => e.kind), ["server-restart"]);

	// Their despawn later still announces the close, via the re-keyed ids.
	markers = manyVendys(10, 101);
	feed.tick();
	assert.deepEqual(a.events.map((e) => e.kind), ["server-restart", "deepsea-gone"]);
});

test("a deepsea that ended during the restart closes on the reshuffle pass", () => {
	let markers = manyVendys(10, 1);
	const a = fakeBot("A", () => markers);
	const feed = makeFeed();
	feed.subscribeQuiet(a);
	feed.tick(); // seed

	markers = [...manyVendys(10, 1), oceanVendy(50, -400, 1500), oceanVendy(51, 3400, 900)];
	feed.tick();
	feed.tick();
	feed.tick(); // deepsea open
	a.events.length = 0;

	markers = manyVendys(10, 101); // restart; no ocean vendys came back
	feed.tick();
	assert.deepEqual(
		a.events.map((e) => e.kind).sort(),
		["deepsea-gone", "server-restart"],
	);
});

test("on-map vendys are untouched by the deep-sea buffering", () => {
	let markers = [vending(1)];
	const a = fakeBot("A", () => markers);
	const feed = makeFeed();
	feed.subscribeQuiet(a);
	feed.tick(); // seed

	markers = [vending(1), vending(2)];
	feed.tick();
	assert.deepEqual(a.events.map((e) => e.kind), ["vending"], "announces immediately");
});

// --- delayed loot announcements (oil-rig crate unlock / heli crash fire) ---
// Rust emits no event for either, so the feed arms a wall-clock deadline off
// the marker change it CAN see. Tests move the deadline instead of waiting.

const heliAt = (id, x, y) => ({ id, type: 8, x, y });
const due = (feed, kind) => feed.pendingLoot.find((p) => p.kind === kind);
const expire = (feed, kind, overdueMs = 0) => {
	due(feed, kind).due = Date.now() - overdueMs;
};

test("oil call arms a crate-unlock follow-up that fires on a later tick", () => {
	let markers = [];
	const monuments = [
		{ token: "large_oil_rig", x: 1000, y: 1000 },
		{ token: "oil_rig_small", x: 9000, y: 9000 },
	];
	const a = fakeBot("A", () => markers, monuments);
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	feed.tick(); // seed + map fetch
	markers = [ch47(70, 1200, 1000)];
	feed.tick();

	const pending = due(feed, "large-lootable");
	assert.ok(pending, "large crate unlock armed by the call");
	assert.ok(
		Math.abs(pending.due - (Date.now() + MarkerFeed.OIL_CRATE_UNLOCK_MS)) < 2000,
		"due ~15 min after the CH47 showed up",
	);
	assert.equal(due(feed, "small-lootable"), undefined, "small rig untouched");

	feed.tick(); // not due yet
	assert.deepEqual(a.events.map((e) => e.kind), ["large-called"]);

	expire(feed, "large-lootable");
	feed.tick();
	assert.deepEqual(
		a.events.map((e) => e.kind),
		["large-called", "large-lootable"],
	);
	assert.equal(feed.pendingLoot.length, 0, "fires once, then it's spent");
});

test("re-calling the same rig restarts its clock instead of queueing a second line", () => {
	let markers = [];
	const monuments = [{ token: "large_oil_rig", x: 1000, y: 1000 }];
	const a = fakeBot("A", () => markers, monuments);
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	feed.tick(); // seed
	markers = [ch47(70, 1200, 1000)];
	feed.tick();
	// Still pending (a minute out) when a second CH47 calls the rig again.
	due(feed, "large-lootable").due = Date.now() + 60 * 1000;
	markers = [ch47(70, 1200, 1000), ch47(71, 1100, 1000)];
	feed.tick();

	assert.equal(feed.pendingLoot.length, 1, "one pending announcement, not two");
	assert.ok(
		due(feed, "large-lootable").due > Date.now() + 60 * 1000,
		"the newer call pushed the deadline out",
	);
	assert.deepEqual(
		a.events.map((e) => e.kind),
		["large-called", "large-called"],
		"no unlock line yet",
	);
});

test("heli SHOT DOWN arms the crate-fire follow-up; an off-map despawn does not", () => {
	let markers = [heliAt(9, 500, 500)];
	const a = fakeBot("A", () => markers); // serverInfo.mapSize = 3000
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	feed.tick(); // seed (heli excluded)
	feed.tick(); // spawn
	markers = [];
	feed.tick(); // vanished inside the playable square = killed

	assert.ok(due(feed, "heli-lootable"), "crates armed for a downed heli");
	expire(feed, "heli-lootable");
	feed.tick();
	assert.deepEqual(
		a.events.map((e) => e.kind),
		["heli", "heli-down", "heli-lootable"],
	);

	// Second heli times out and leaves over the ocean: no crates, no follow-up.
	a.events.length = 0;
	markers = [heliAt(10, 4200, 500)];
	feed.tick(); // spawn
	markers = [];
	feed.tick(); // vanished off-map = despawned whole
	assert.equal(due(feed, "heli-lootable"), undefined, "nothing to loot");
	assert.deepEqual(a.events.map((e) => e.kind), ["heli", "heli-down"]);
});

test("a deadline missed by more than the grace window is dropped, not announced late", () => {
	let markers = [heliAt(9, 500, 500)];
	const a = fakeBot("A", () => markers);
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	feed.tick(); // seed
	feed.tick(); // spawn
	markers = [];
	feed.tick(); // down -> armed
	a.events.length = 0;

	// The bot was dark far past the deadline (server restart / long outage).
	expire(feed, "heli-lootable", MarkerFeed.LOOT_GRACE_MS + 1000);
	feed.tick();
	assert.deepEqual(a.events, [], "stale news stays unsaid");
	assert.equal(feed.pendingLoot.length, 0, "and is cleared");
});

test("wipe and last-unsubscribe drop pending loot timers", () => {
	let markers = [heliAt(9, 500, 500)];
	const a = fakeBot("A", () => markers);
	const feed = makeFeed();
	feed.subscribeQuiet(a);
	feed.tick();
	feed.tick();
	markers = [];
	feed.tick();
	assert.equal(feed.pendingLoot.length, 1);
	feed.resetForWipe();
	assert.deepEqual(feed.pendingLoot, [], "the crate wiped with the map");

	const b = fakeBot("B", () => [heliAt(9, 500, 500)]);
	const feed2 = new MarkerFeed("k2");
	feed2.pollMarkers = true; // see makeFeed(): the real poll is stopped
	feed2.subscribe(b);
	feed2.tick();
	feed2.tick();
	b.rustplus.getMapMarkers = (cb) => cb({ response: { mapMarkers: { markers: [] } } });
	feed2.tick();
	assert.equal(feed2.pendingLoot.length, 1);
	feed2.unsubscribe(b);
	assert.deepEqual(feed2.pendingLoot, [], "nobody left to announce to");
});

// --- crash site: the spot a shot-down heli fell ---

test("a heli SHOT DOWN leaves its crash site; an off-map despawn leaves none", () => {
	let markers = [heliAt(9, 500, 500)];
	const a = fakeBot("A", () => markers); // mapSize 3000
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	feed.tick(); // seed
	feed.tick(); // spawn
	markers = [];
	feed.tick(); // killed inside the playable square

	assert.ok(feed.heliDown, "crash site recorded");
	assert.equal(feed.heliDown.x, 500);
	assert.equal(feed.heliDown.y, 500);
	assert.ok(feed.heliDown.at > 0);

	// A later heli that times out over the ocean must not overwrite it with a
	// despawn spot — nothing crashed there.
	const wreck = feed.heliDown;
	markers = [heliAt(10, 4200, 500)];
	feed.tick();
	markers = [];
	feed.tick();
	assert.equal(feed.heliDown, wreck, "off-map despawn leaves the old wreck alone");
});

test("a wipe clears the crash site with the map", () => {
	let markers = [heliAt(9, 500, 500)];
	const a = fakeBot("A", () => markers);
	const feed = makeFeed();
	feed.subscribeQuiet(a);
	feed.tick();
	feed.tick();
	markers = [];
	feed.tick();
	assert.ok(feed.heliDown);
	feed.resetForWipe();
	assert.equal(feed.heliDown, null);
});

// --- event-state persistence: a node restart/redeploy must not reset history ---
// The store side is feedStateStore.test.js; here the feed's serialize/restore
// round-trip is driven through JSON like the real file path would.

function makeFeedWithCapture(markersRefBot, restore) {
	const captured = [];
	const feed = new MarkerFeed("1.2.3.4:28082", {
		restore,
		onEventState: (s) => captured.push(JSON.parse(JSON.stringify(s))),
	});
	feed.subscribeQuiet = (bot) => feed.subscribers.add(bot);
	feed.pollMarkers = true; // see makeFeed(): the real poll is stopped
	if (markersRefBot) feed.subscribeQuiet(markersRefBot);
	return { feed, captured };
}

test("event history round-trips: a restarted feed keeps !heli/!cargo answers", () => {
	let markers = [heliAt(9, 500, 500)];
	const a = fakeBot("A", () => markers);
	const { feed, captured } = makeFeedWithCapture(a);

	feed.tick(); // seed
	feed.tick(); // heli spawn
	markers = [];
	feed.tick(); // shot down -> heliLeft, crash site, loot timer armed
	assert.ok(captured.length > 0, "state changes were handed to the store");
	const state = captured[captured.length - 1];

	// "New process": same server, restored state, heli long gone.
	const b = fakeBot("B", () => []);
	const { feed: feed2 } = makeFeedWithCapture(b, state);
	assert.equal(feed2.lastHeli, feed.lastHeli, "!heli spawn time survives");
	assert.equal(feed2.heliLeft, feed.heliLeft, "!heli down time survives");
	assert.deepEqual(feed2.heliDown, feed.heliDown, "crash site survives");
	assert.equal(feed2.pendingLoot.length, 1, "armed crate timer survives");

	feed2.tick(); // seed on the new process
	feed2.tick();
	assert.deepEqual(b.events, [], "restoring history announces nothing by itself");
});

test("an in-flight heli is adopted after a restart, not re-announced — and its down still is", () => {
	let markers = [heliAt(9, 500, 500)];
	const a = fakeBot("A", () => markers);
	const { feed, captured } = makeFeedWithCapture(a);
	feed.tick(); // seed
	feed.tick(); // spawn announced by the OLD process
	const state = captured[captured.length - 1];

	const b = fakeBot("B", () => markers);
	const { feed: feed2 } = makeFeedWithCapture(b, state);
	feed2.tick(); // seed: heli id restored -> adopted
	feed2.tick();
	assert.deepEqual(b.events, [], "no second 'heli inbound' after the restart");
	assert.equal(feed2.heliMarker.id, 9, "the flight is tracked");

	markers = [];
	feed2.tick(); // down detection still works across the restart
	assert.deepEqual(b.events.map((e) => e.kind), ["heli-down"]);
});

test("a heli that ended while the process was down stays unsaid", () => {
	let markers = [heliAt(9, 500, 500)];
	const a = fakeBot("A", () => markers);
	const { feed, captured } = makeFeedWithCapture(a);
	feed.tick();
	feed.tick(); // spawn
	const state = captured[captured.length - 1];

	// New process comes up AFTER the heli is gone: we can't know when or how.
	const b = fakeBot("B", () => []);
	const { feed: feed2 } = makeFeedWithCapture(b, state);
	feed2.tick(); // seed: restored heli id no longer exists
	feed2.tick();
	assert.deepEqual(b.events, [], "no invented 'down'/'left' line");
	assert.equal(feed2.heliMarker, null);
	assert.ok(feed2.lastHeli > 0, "spawn history still answers !heli");
});

test("a restored loot timer fires; one the downtime overran is dropped", () => {
	const soon = { kind: "large-lootable", due: Date.now() + 60 * 1000 };
	const dead = {
		kind: "small-lootable",
		due: Date.now() - MarkerFeed.LOOT_GRACE_MS - 1000,
	};
	const b = fakeBot("B", () => []);
	const { feed } = makeFeedWithCapture(b, {
		pendingLoot: [soon, dead],
	});
	assert.deepEqual(
		feed.pendingLoot.map((p) => p.kind),
		["large-lootable"],
		"the overrun timer is not restored at all",
	);
	feed.tick(); // seed
	due(feed, "large-lootable").due = Date.now();
	feed.tick();
	assert.deepEqual(b.events.map((e) => e.kind), ["large-lootable"]);
});

test("resetForWipe persists the CLEARED state so a restart can't resurrect pre-wipe history", () => {
	let markers = [heliAt(9, 500, 500)];
	const a = fakeBot("A", () => markers);
	const { feed, captured } = makeFeedWithCapture(a);
	feed.tick();
	feed.tick(); // spawn -> history exists
	feed.resetForWipe();

	const state = captured[captured.length - 1];
	assert.equal(state.lastHeli, 0, "the stored copy is the cleared one");
	assert.equal(state.heliMarker, null);
	assert.deepEqual(state.pendingLoot, []);

	const b = fakeBot("B", () => []);
	const { feed: feed2 } = makeFeedWithCapture(b, state);
	assert.equal(feed2.lastHeli, 0, "!heli answers 'hasnt been seen yet' after the wipe");
});

// --- map geometry retention + on-demand JPEG (the prod "fried map" fix:
// stripping the getMap response down to monuments also dropped the
// width/height/oceanMargin that mapMeta serves and left mapImage 404ing) ---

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
	const a = fakeBot("A", () => []);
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

test("fetchMapImage: concurrent viewers share ONE getMap, both get the jpg", async () => {
	const a = fakeBot("A", () => []);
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
	const a = fakeBot("A", () => []);
	a.connected = false;
	const feed = makeFeed();
	feed.subscribeQuiet(a);
	assert.equal(await feed.fetchMapImage(), null);
});

test("fetchMapImage: a callback that never fires times out to null", async () => {
	const a = fakeBot("A", () => []);
	a.rustplus.getMap = () => {}; // socket died mid-request — no callback, ever
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	const saved = MarkerFeed.MAP_IMAGE_TIMEOUT_MS;
	MarkerFeed.MAP_IMAGE_TIMEOUT_MS = 20;
	try {
		assert.equal(await feed.fetchMapImage(), null);
		assert.equal(feed.mapImageFetch, null, "a timed-out fetch doesn't wedge the slot");
	} finally {
		MarkerFeed.MAP_IMAGE_TIMEOUT_MS = saved;
	}
});

test("fetchMapImage: response without a jpg resolves null (route 404s, client retries)", async () => {
	const a = fakeBot("A", () => []);
	a.rustplus.getMap = (cb) => cb(mapResponse({ jpgImage: Buffer.alloc(0) }));
	const feed = makeFeed();
	feed.subscribeQuiet(a);
	assert.equal(await feed.fetchMapImage(), null);
});

// --- map JPEG: per-wipe cache + cold-fetch cooldown (readiness audit
// 2026-07-27: "any logged-in user can drain the Rust+ budget for a whole game
// server" — a cold getMap costs 5 tokens and a client that omits If-None-Match
// in a loop paid them over and over) ---

const { mapImageCache } = require("./mapImageCache.js");

// Every feed in this file shares one serverKey, and the cache is process-wide —
// so a version string per test keeps them from reading each other's entries.
function countingMapBot(id) {
	const bot = fakeBot(id, () => []);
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
	const a = fakeBot("A", () => []);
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
	const a = fakeBot("A", () => []);
	a.rustplus.getMap = () => {}; // hangs until the timeout
	const feed = makeFeed();
	feed.subscribeQuiet(a);

	const saved = MarkerFeed.MAP_IMAGE_TIMEOUT_MS;
	MarkerFeed.MAP_IMAGE_TIMEOUT_MS = 20;
	try {
		const pending = feed.fetchMapImage("seed4:3000:1000");
		assert.ok(feed.mapImageCooldownUntil > Date.now(), "armed while in flight");
		assert.equal(await pending, null);
	} finally {
		MarkerFeed.MAP_IMAGE_TIMEOUT_MS = saved;
	}
});

// --- map geometry fetch: the 2026-07-30 token-bucket death spiral ---
//
// tick() used to fire a getMap (5 tokens + ~1MB) on EVERY tick while `map` was
// unset. On a server where the first one didn't land, that storm drained the
// 25-token bucket in ~8s, starved getInfo (no map size, so no mapVersion, so a
// permanent 404 on the dashboard map) and starved the getMap itself — so `map`
// stayed null and the next tick fired another. It never recovered.

function silentMapBot(id) {
	// getMap that NEVER answers — exactly the starved-socket case.
	const bot = fakeBot(id, () => []);
	bot.mapCalls = 0;
	bot.rustplus.getMap = () => {
		bot.mapCalls++;
	};
	return bot;
}

test("geometry getMap is rate-limited when it never answers (no token storm)", () => {
	const bot = silentMapBot("A");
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

test("geometry getMap stops entirely once the map lands", () => {
	const bot = fakeBot("A", () => [], [{ token: "airfield", x: 1, y: 2 }]);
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

test("fetchMapImage: an explicit delegate serves a bot with no subscription", async () => {
	// The hibernating case: the bot released its feed subscription, so
	// pickDelegate() finds nobody, but its socket is still live.
	const bot = fakeBot("A", () => []);
	bot.rustplus.getMap = (cb) =>
		cb({ response: { map: { monuments: [], jpgImage: [1, 2, 3] } } });
	const feed = makeFeed(); // deliberately NO subscribers

	assert.equal(await feed.fetchMapImage(null), null, "no delegate -> no image");

	const jpg = await feed.fetchMapImage(null, bot);
	assert.ok(Buffer.isBuffer(jpg) && jpg.length === 3, "explicit delegate works");
	assert.ok(feed.map, "and the response also fills the geometry mapMeta needs");
});

test("fetchMapImage: a disconnected explicit delegate is refused", async () => {
	const bot = fakeBot("A", () => []);
	bot.connected = false;
	const feed = makeFeed();
	assert.equal(await feed.fetchMapImage(null, bot), null);
});

test("fetchMapImage: a delegate mid-reconnect (socket not built yet) does not throw", async () => {
	// initConnection assigns a fresh RustPlus whose `websocket` is only created
	// later inside connect(). isConnected() reads this.websocket.readyState with
	// no null guard, so a map request landing in that window used to throw
	// TypeError out of fetchMapImage -> 500 -> a bodyless 502 at the browser.
	const bot = fakeBot("A", () => []);
	bot.rustplus.websocket = undefined;
	bot.rustplus.isConnected = () => bot.rustplus.websocket.readyState === 1; // the real one
	const feed = makeFeed();
	assert.equal(await feed.fetchMapImage(null, bot), null, "refused, not thrown");
});

test("fetchMapImage: a failed fetch backs off briefly, not for the full cooldown", async () => {
	// The 30s cooldown is for SUCCESS (the cache serves it anyway). Applying it to
	// failures answered every 5s dashboard retry "no map" instantly for half a
	// minute, which was most of the perceived load time.
	const bot = fakeBot("A", () => []);
	bot.rustplus.getMap = (cb) => cb({ response: { map: {} } }); // answers, no jpg
	const feed = makeFeed();
	feed.subscribeQuiet(bot);
	assert.equal(await feed.fetchMapImage(null), null);
	const waited = feed.mapImageCooldownUntil - Date.now();
	assert.ok(
		waited <= MarkerFeed.MAP_IMAGE_RETRY_MS + 50,
		`failure backoff should be ~${MarkerFeed.MAP_IMAGE_RETRY_MS}ms, got ${waited}ms`,
	);
});

test("the marker poll is stopped by default, and the map geometry still is not", () => {
	// A feed built the way production builds it: no test override.
	const feed = new MarkerFeed("1.2.3.4:28082");
	feed.subscribers.add(fakeBot("A", () => [vending(1)], [{ token: "oil_rig_small", x: 0, y: 0 }]));

	let mapCalls = 0;
	const bot = [...feed.subscribers][0];
	const realGetMap = bot.rustplus.getMap;
	bot.rustplus.getMap = (cb) => {
		mapCalls++;
		return realGetMap(cb);
	};

	feed.tick();

	assert.equal(bot.markerCalls, 0, "getMapMarkers must not be called");
	assert.equal(feed.latestMarkers, null, "no snapshot without a poll");
	assert.equal(mapCalls, 1, "the map geometry fetch still runs");
	assert.ok(feed.map, "monuments/geometry retained");
});
