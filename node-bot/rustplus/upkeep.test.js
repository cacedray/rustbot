const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	isToolCupboard,
	upkeepSecondsLeft,
	upkeepMessage,
	upkeepHoursCompact,
	upkeepSummaryLines,
	diffUpkeepAlerts,
	emptyUpkeepMaterials,
	missingUpkeepText,
	upkeepSlots,
} = require("./upkeep.js");

// Stub item-name resolver, keyed by the REAL upkeep-material ids (the stock
// filter in upkeepMessage matches on them).
const WOOD = -151838493;
const STONES = -2099697608;
const FRAGS = 69511070;
const HQM = 317398316;
const names = {
	[WOOD]: "Wood",
	[STONES]: "Stones",
	[FRAGS]: "Metal Fragments",
	[HQM]: "High Quality Metal",
};
const nameOf = (id) => names[id] || String(id);

const NOW = 1_000_000; // fixed "now" in seconds
const tc = (expiryOffsetSecs, items = []) => ({
	hasProtection: true,
	protectionExpiry: NOW + expiryOffsetSecs,
	items,
});

test("isToolCupboard: only hasProtection=true counts", () => {
	assert.equal(isToolCupboard(tc(3600)), true);
	assert.equal(isToolCupboard({ hasProtection: false, capacity: 24 }), false);
	assert.equal(isToolCupboard({ value: true }), false); // a switch
	assert.equal(isToolCupboard(null), false);
});

test("upkeepSecondsLeft clamps and handles missing expiry", () => {
	assert.equal(upkeepSecondsLeft(tc(7200), NOW), 7200);
	assert.equal(upkeepSecondsLeft(tc(-100), NOW), 0); // already expired
	assert.equal(upkeepSecondsLeft({ hasProtection: true }, NOW), 0); // no expiry
	assert.equal(upkeepSecondsLeft(null, NOW), 0);
});

test("upkeepMessage formats time + non-empty stock", () => {
	const payload = tc(2 * 86400 + 5 * 3600, [
		{ itemId: WOOD, quantity: 10000 },
		{ itemId: STONES, quantity: 5000 },
		{ itemId: HQM, quantity: 0 }, // zero -> hidden
	]);
	assert.equal(
		upkeepMessage(payload, nameOf, NOW),
		"Upkeep: 2d 5h left | Wood 10000, Stones 5000",
	);
});

test("upkeepMessage lists ONLY upkeep materials - tools in the TC are noise", () => {
	const payload = tc(3600, [
		{ itemId: 200797843, quantity: 1 }, // a hammer-ish tool id
		{ itemId: STONES, quantity: 3000 },
		{ itemId: -1289478500, quantity: 2 }, // more non-material clutter
	]);
	assert.equal(upkeepMessage(payload, nameOf, NOW), "Upkeep: 1h 0m left | Stones 3000");
	// Nothing but tools stocked -> no stock section at all.
	assert.equal(
		upkeepMessage(tc(3600, [{ itemId: 200797843, quantity: 1 }]), nameOf, NOW),
		"Upkeep: 1h 0m left",
	);
});

test("upkeepMessage says EXPIRED with no time left", () => {
	assert.equal(upkeepMessage(tc(-1, []), nameOf, NOW), "Upkeep: EXPIRED");
});

test("upkeepHoursCompact: hours never roll into days, minutes zero-padded", () => {
	assert.equal(upkeepHoursCompact(3 * 3600 + 10 * 60), "3hr10min");
	assert.equal(upkeepHoursCompact(10 * 3600 + 5 * 60), "10hr05min");
	assert.equal(upkeepHoursCompact(30 * 3600 + 5 * 60), "30hr05min"); // not "1d 6h"
	assert.equal(upkeepHoursCompact(42 * 60), "42min");
	assert.equal(upkeepHoursCompact(30), "1min"); // alive -> never "0min"
	assert.equal(upkeepHoursCompact(0), "EXPIRED");
});

test("upkeepSummaryLines joins TCs compactly and splits at the chat limit", () => {
	const tcs = [
		{ name: "main", payload: tc(3 * 3600 + 10 * 60) },
		{ name: "outer1", payload: tc(10 * 3600 + 5 * 60) },
		{ name: "old", payload: tc(-5) },
	];
	assert.deepEqual(upkeepSummaryLines(tcs, NOW), [
		"main - 3hr10min, outer1 - 10hr05min, old - EXPIRED",
	]);
	// A roster too long for one Rust chat line splits BETWEEN entries, never inside one.
	assert.deepEqual(upkeepSummaryLines(tcs, NOW, 40), [
		"main - 3hr10min, outer1 - 10hr05min",
		"old - EXPIRED",
	]);
	assert.deepEqual(upkeepSummaryLines([], NOW), []);
});

test("diffUpkeepAlerts fires once when crossing below threshold", () => {
	const monitors = [
		{ id: "a", name: "Main TC", payload: tc(3600) }, // 1h left -> below 24h
		{ id: "b", name: "Far TC", payload: tc(5 * 86400) }, // 5d left -> above
	];
	const threshold = 86400; // 24h
	const r = diffUpkeepAlerts(monitors, threshold, new Set(), nameOf, NOW);
	assert.equal(r.alerts.length, 1);
	assert.equal(r.alerts[0].id, "a");
	assert.ok(r.nextAlerted.has("a"));
	assert.ok(!r.nextAlerted.has("b"));

	// Next poll, still below -> no repeat alert.
	const r2 = diffUpkeepAlerts(monitors, threshold, r.nextAlerted, nameOf, NOW);
	assert.equal(r2.alerts.length, 0);
	assert.ok(r2.nextAlerted.has("a"));
});

test("diffUpkeepAlerts re-arms after a refill above threshold", () => {
	const threshold = 86400;
	let r = diffUpkeepAlerts(
		[{ id: "a", name: "Main TC", payload: tc(3600) }],
		threshold,
		new Set(),
		nameOf,
		NOW,
	);
	assert.equal(r.alerts.length, 1);
	// Refilled: now 5 days left -> above threshold, drops from alerted.
	r = diffUpkeepAlerts(
		[{ id: "a", name: "Main TC", payload: tc(5 * 86400) }],
		threshold,
		r.nextAlerted,
		nameOf,
		NOW,
	);
	assert.equal(r.alerts.length, 0);
	assert.ok(!r.nextAlerted.has("a"));
	// Drops below again -> alerts again.
	r = diffUpkeepAlerts(
		[{ id: "a", name: "Main TC", payload: tc(1800) }],
		threshold,
		r.nextAlerted,
		nameOf,
		NOW,
	);
	assert.equal(r.alerts.length, 1);
});

test("diffUpkeepAlerts ignores non-TC payloads and bad input", () => {
	const monitors = [
		{ id: "x", name: "Box", payload: { hasProtection: false, items: [] } },
		{ id: "y", name: "Switch", payload: { value: true } },
		null,
	];
	const r = diffUpkeepAlerts(monitors, 86400, new Set(), nameOf, NOW);
	assert.equal(r.alerts.length, 0);
	assert.equal(r.nextAlerted.size, 0);
	assert.deepEqual(diffUpkeepAlerts(null, 86400, new Set(), nameOf, NOW).alerts, []);
});

// --- expiry escalation (tier 2) ---

test("running out of upkeep escalates: low fires, then expired fires once", () => {
	const threshold = 86400;
	// 1h left -> low
	let r = diffUpkeepAlerts(
		[{ id: "a", name: "Main TC", payload: tc(3600) }],
		threshold, new Map(), nameOf, NOW,
	);
	assert.equal(r.alerts.length, 1);
	assert.equal(r.alerts[0].tier, "low");
	// ran out -> expired alert
	r = diffUpkeepAlerts(
		[{ id: "a", name: "Main TC", payload: tc(-10) }],
		threshold, r.nextAlerted, nameOf, NOW,
	);
	assert.equal(r.alerts.length, 1);
	assert.equal(r.alerts[0].tier, "expired");
	// still expired -> silent
	r = diffUpkeepAlerts(
		[{ id: "a", name: "Main TC", payload: tc(-3600) }],
		threshold, r.nextAlerted, nameOf, NOW,
	);
	assert.equal(r.alerts.length, 0);
	assert.equal(r.nextAlerted.get("a"), "expired");
});

test("a small top-up after expiry re-alerts LOW; full refill re-arms everything", () => {
	const threshold = 86400;
	let r = diffUpkeepAlerts(
		[{ id: "a", name: "Main TC", payload: tc(-10) }],
		threshold, new Map([["a", "low"]]), nameOf, NOW,
	);
	assert.equal(r.alerts[0].tier, "expired");
	// topped up to 2h -> still under threshold, but no longer decaying: LOW again
	r = diffUpkeepAlerts(
		[{ id: "a", name: "Main TC", payload: tc(7200) }],
		threshold, r.nextAlerted, nameOf, NOW,
	);
	assert.equal(r.alerts.length, 1);
	assert.equal(r.alerts[0].tier, "low");
	// filled properly -> above threshold -> re-armed, no alert
	r = diffUpkeepAlerts(
		[{ id: "a", name: "Main TC", payload: tc(5 * 86400) }],
		threshold, r.nextAlerted, nameOf, NOW,
	);
	assert.equal(r.alerts.length, 0);
	assert.equal(r.nextAlerted.size, 0);
});

test("a tracked TC that stops reporting protection (decayed out) counts as expired", () => {
	const r = diffUpkeepAlerts(
		[{ id: "a", name: "Main TC", payload: { hasProtection: false, items: [] } }],
		86400, new Map([["a", "low"]]), nameOf, NOW,
	);
	assert.equal(r.alerts.length, 1);
	assert.equal(r.alerts[0].tier, "expired");
	// but a box that was never a TC stays invisible
	const r2 = diffUpkeepAlerts(
		[{ id: "b", name: "Box", payload: { hasProtection: false, items: [] } }],
		86400, new Map(), nameOf, NOW,
	);
	assert.equal(r2.alerts.length, 0);
});

test("an entity-info timeout neither alerts nor re-arms (state carried)", () => {
	const prev = new Map([["a", "low"]]);
	const r = diffUpkeepAlerts(
		[{ id: "a", name: "Main TC", payload: null }],
		86400, prev, nameOf, NOW,
	);
	assert.equal(r.alerts.length, 0);
	assert.equal(r.nextAlerted.get("a"), "low", "lag must not re-arm the alert");
});

test("legacy Set state (pre-escalation) is read as all-low", () => {
	// Still below threshold and previously alerted via the old Set shape -> silent.
	const r = diffUpkeepAlerts(
		[{ id: "a", name: "Main TC", payload: tc(3600) }],
		86400, new Set(["a"]), nameOf, NOW,
	);
	assert.equal(r.alerts.length, 0);
	assert.equal(r.nextAlerted.get("a"), "low");
});

test("upkeepMessage sums slots per item and prints build-tier order", () => {
	const payload = tc(3600, [
		{ itemId: FRAGS, quantity: 1000 },
		{ itemId: WOOD, quantity: 500 },
		{ itemId: FRAGS, quantity: 1000 }, // second frags stack -> summed, not repeated
		{ itemId: FRAGS, quantity: 0 }, // empty slot ignored
	]);
	// Wood first despite the frags slot coming first: build-tier order, not slot order.
	assert.equal(
		upkeepMessage(payload, nameOf, NOW),
		"Upkeep: 1h 0m left | Wood 500, Metal Fragments 2000",
	);
});

// --- "what's missing" on a decaying TC ---

test("emptyUpkeepMaterials lists only the empties, in build-tier order", () => {
	const payload = tc(0, [
		{ itemId: FRAGS, quantity: 2000 },
		{ itemId: WOOD, quantity: 0 }, // emptied slot reads as none
		{ itemId: 12345, quantity: 9 }, // a tool: never an upkeep material
	]);
	assert.deepEqual(emptyUpkeepMaterials(payload), [WOOD, STONES, HQM]);
});

test("a fully stocked TC is missing nothing", () => {
	const payload = tc(0, [
		{ itemId: WOOD, quantity: 1 },
		{ itemId: STONES, quantity: 1 },
		{ itemId: FRAGS, quantity: 1 },
		{ itemId: HQM, quantity: 1 },
	]);
	assert.deepEqual(emptyUpkeepMaterials(payload), []);
	assert.equal(missingUpkeepText(payload, nameOf), "", "caller keeps its plain wording");
});

test("missingUpkeepText names the piles, and collapses a bare TC", () => {
	assert.equal(
		missingUpkeepText(tc(0, [{ itemId: WOOD, quantity: 4000 }]), nameOf),
		"out of Stones, Metal Fragments, High Quality Metal",
	);
	assert.equal(missingUpkeepText(tc(0, []), nameOf), "TC is empty");
});

// --- resource-slot occupancy ---

test("upkeepSlots counts material stacks against the 24-slot resource grid", () => {
	// A real TC answers capacity 29: 24 resource slots + 5 tool slots. Tools
	// must not count as used, and must not inflate the denominator either.
	const payload = {
		hasProtection: true,
		protectionExpiry: NOW + 3600,
		capacity: 29,
		items: [
			{ itemId: WOOD, quantity: 1000 },
			{ itemId: WOOD, quantity: 1000 },
			{ itemId: STONES, quantity: 500 },
			{ itemId: 12345, quantity: 1 }, // hammer
			{ itemId: 6789, quantity: 1 }, // building plan
			{ itemId: HQM, quantity: 0 }, // emptied slot
		],
	};
	assert.deepEqual(upkeepSlots(payload), { used: 3, capacity: 24 });
});

test("upkeepSlots: no usable capacity -> null (panel hides the bar)", () => {
	assert.equal(upkeepSlots({ items: [{ itemId: WOOD, quantity: 5 }] }), null);
	assert.equal(upkeepSlots({ capacity: 5, items: [] }), null);
	assert.equal(upkeepSlots(null), null);
});
