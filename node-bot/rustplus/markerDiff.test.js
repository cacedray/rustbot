const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	seedIds,
	diffMarkers,
	vanished,
	oilRigCalls,
	isIdReshuffle,
	RESHUFFLE_MIN,
} = require("./markerDiff.js");

// Behavior snapshot of the marker polling logic that used to live inline in
// RustPlusBot.refreshMapMarkers/initMapMarkers — locked in before the shared
// MarkerFeed refactor so equivalence is provable.

const vending = (id, x = 100, y = 100) => ({ id, type: 3, x, y });
const heli = (id, x = 500, y = 500) => ({ id, type: 8, x, y });
const cargo = (id, x = 900, y = 900) => ({ id, type: 5, x, y });
const ch47 = (id, x = 0, y = 0) => ({ id, type: 4, x, y });
const player = (id) => ({ id, type: 1, x: 1, y: 1 });

test("seedIds: everything except heli/cargo, so in-progress events still announce", () => {
	const ids = seedIds([vending(1), heli(2), cargo(3), ch47(4), player(5)]);
	assert.deepEqual([...ids].sort(), [1, 4, 5]);
});

test("new vending machine fires a vending event; known one doesn't", () => {
	const prev = new Set([1]);
	const { events } = diffMarkers(prev, [vending(1), vending(2)]);
	assert.equal(events.length, 1);
	assert.equal(events[0].kind, "vending");
	assert.equal(events[0].marker.id, 2);
});

test("heli/cargo spawn events + current markers tracked every pass", () => {
	const { events, heliMarker, cargoMarker } = diffMarkers(new Set(), [heli(10), cargo(11)]);
	assert.deepEqual(events.map((e) => e.kind).sort(), ["cargo", "heli"]);
	assert.equal(heliMarker.id, 10);
	assert.equal(cargoMarker.id, 11);

	// Second pass, same markers: no events, but heli/cargo still reported.
	const second = diffMarkers(new Set([10, 11]), [heli(10), cargo(11)]);
	assert.equal(second.events.length, 0);
	assert.equal(second.heliMarker.id, 10);
	assert.equal(second.cargoMarker.id, 11);
});

test("heli down / cargo left: previous marker missing from the next id set", () => {
	const pass1 = diffMarkers(new Set(), [heli(10), cargo(11)]);
	const pass2 = diffMarkers(pass1.nextIds, [vending(1)]);
	assert.equal(vanished(pass1.heliMarker, pass2.nextIds), true);
	assert.equal(vanished(pass1.cargoMarker, pass2.nextIds), true);
	assert.equal(pass2.heliMarker, null);
	// Nothing previously tracked -> nothing vanished.
	assert.equal(vanished(null, pass2.nextIds), false);
});

test("player markers (type 1) never create events", () => {
	const { events, nextIds } = diffMarkers(new Set(), [player(77), player(78)]);
	assert.equal(events.length, 0);
	// Their ids still land in the id set (same as the old inline logic).
	assert.equal(nextIds.has(77), true);
});

test("new CH47 fires a ch47 event for the oil-call check", () => {
	const { events } = diffMarkers(new Set(), [ch47(42)]);
	assert.equal(events[0].kind, "ch47");
});

// --- isIdReshuffle: server restart re-keys every entity id ---

// N vendys with ids offset by `base` — "the same machines, re-registered".
const vendys = (n, base) =>
	Array.from({ length: n }, (_, i) => vending(base + i));

test("isIdReshuffle: a restart (mass new vendys + mass vanished ids) trips it", () => {
	const pass1 = diffMarkers(new Set(), vendys(10, 1));
	const pass2 = diffMarkers(pass1.nextIds, vendys(10, 101));
	assert.equal(isIdReshuffle(pass1.nextIds, pass2.nextIds, pass2.events), true);
});

test("isIdReshuffle: a deep-sea burst (new ids, nothing removed) does NOT trip it", () => {
	const prev = diffMarkers(new Set(), vendys(20, 1));
	const burst = [...vendys(20, 1), ...vendys(RESHUFFLE_MIN + 2, 500)];
	const next = diffMarkers(prev.nextIds, burst);
	assert.equal(isIdReshuffle(prev.nextIds, next.nextIds, next.events), false);
});

test("isIdReshuffle: normal churn (one placed, one picked up) does NOT trip it", () => {
	const prev = diffMarkers(new Set(), vendys(20, 1));
	const churned = [...vendys(19, 2), vending(999)]; // id 1 gone, 999 new
	const next = diffMarkers(prev.nextIds, churned);
	assert.equal(isIdReshuffle(prev.nextIds, next.nextIds, next.events), false);
});

test("isIdReshuffle: below-threshold reshuffle stays quiet (tiny map tradeoff)", () => {
	const pass1 = diffMarkers(new Set(), vendys(RESHUFFLE_MIN - 1, 1));
	const pass2 = diffMarkers(pass1.nextIds, vendys(RESHUFFLE_MIN - 1, 101));
	assert.equal(isIdReshuffle(pass1.nextIds, pass2.nextIds, pass2.events), false);
});

test("oilRigCalls: within 600 of the rig counts as a call, farther doesn't", () => {
	const monuments = [
		{ token: "large_oil_rig", x: 1000, y: 1000 },
		{ token: "oil_rig_small", x: 5000, y: 5000 },
	];
	assert.deepEqual(oilRigCalls(monuments, { x: 1400, y: 1000 }), { large: true, small: false });
	assert.deepEqual(oilRigCalls(monuments, { x: 1601, y: 1000 }), { large: false, small: false });
	assert.deepEqual(oilRigCalls(monuments, { x: 5000, y: 4500 }), { large: false, small: true });
	// Missing monuments (map not loaded yet) -> no calls, no crash.
	assert.deepEqual(oilRigCalls(null, { x: 0, y: 0 }), { large: false, small: false });
	assert.deepEqual(oilRigCalls([], { x: 0, y: 0 }), { large: false, small: false });
});
