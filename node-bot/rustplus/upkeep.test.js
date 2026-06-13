const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	isToolCupboard,
	upkeepSecondsLeft,
	upkeepMessage,
	diffUpkeepAlerts,
} = require("./upkeep.js");

// Stub item-name resolver.
const names = { 1: "Wood", 2: "Stone", 3: "Metal Fragments", 4: "High Quality Metal" };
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
		{ itemId: 1, quantity: 10000 },
		{ itemId: 2, quantity: 5000 },
		{ itemId: 4, quantity: 0 }, // zero -> hidden
	]);
	assert.equal(
		upkeepMessage(payload, nameOf, NOW),
		"Upkeep: 2d 5h left | Wood 10000, Stone 5000",
	);
});

test("upkeepMessage says EXPIRED with no time left", () => {
	assert.equal(upkeepMessage(tc(-1, []), nameOf, NOW), "Upkeep: EXPIRED");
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
