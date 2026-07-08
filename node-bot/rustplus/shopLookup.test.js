const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	specificOrders,
	direktOrders,
	findOptions,
} = require("./shopLookup.js");

// Behavior snapshot of the !price/!find selection logic as it lived in
// RustPlusBot (specificItemLookup / direktItemLookup / findItem) — these
// results are what players see, locked before the extraction.

const SULFUR = 69;
const SCRAP = -932201673;
const WOOD = -151838493;

const vendy = (id, orders) => ({ id, type: 3, x: 100, y: 100, sellOrders: orders });
const order = (itemId, cost, stock = 5, currencyId = SCRAP) => ({
	itemId,
	costPerItem: cost,
	amountInStock: stock,
	currencyId,
});

test("specificOrders: currency-filtered, cheapest first, capped at 4", () => {
	const markers = [
		vendy(1, [order(SULFUR, 30), order(SULFUR, 10, 5, WOOD)]), // wood one filtered
		vendy(2, [order(SULFUR, 10)]),
		vendy(3, [order(SULFUR, 20)]),
		vendy(4, [order(SULFUR, 50)]),
		vendy(5, [order(SULFUR, 40)]),
	];
	const picks = specificOrders(markers, SULFUR, SCRAP);
	assert.deepEqual(
		picks.map((p) => p.order.costPerItem),
		[10, 20, 30, 40],
		"sorted ascending, 5th (50) capped away",
	);
});

test("specificOrders: out-of-stock and non-vending markers are invisible", () => {
	const markers = [
		{ id: 9, type: 8 }, // heli marker — no sellOrders at all
		vendy(1, [order(SULFUR, 5, 0)]), // sold out
		vendy(2, [order(SULFUR, 7)]),
	];
	const picks = specificOrders(markers, SULFUR, SCRAP);
	assert.deepEqual(picks.map((p) => p.marker.id), [2]);
});

test("specificOrders: loose id matching (string ids from chat still hit)", () => {
	const markers = [vendy(1, [order(SULFUR, 7)])];
	assert.equal(specificOrders(markers, String(SULFUR), String(SCRAP)).length, 1);
});

test("direktOrders: any currency, marker order preserved (NOT sorted), capped at 6", () => {
	const markers = [
		vendy(1, [order(SULFUR, 50)]),
		vendy(2, [order(SULFUR, 10, 5, WOOD)]),
		vendy(3, [order(SULFUR, 30)]),
		vendy(4, [order(SULFUR, 20)]),
		vendy(5, [order(SULFUR, 40)]),
		vendy(6, [order(SULFUR, 60)]),
		vendy(7, [order(SULFUR, 5)]),
	];
	const picks = direktOrders(markers, SULFUR);
	assert.deepEqual(
		picks.map((p) => p.marker.id),
		[1, 2, 3, 4, 5, 6],
		"first six in marker order; the cheap 7th is NOT pulled forward",
	);
});

test("findOptions: cheapest first, deduped by price+currency, capped at 5", () => {
	const markers = [
		vendy(1, [order(SULFUR, 20)]),
		vendy(2, [order(SULFUR, 20)]), // same price+currency -> dropped as duplicate
		vendy(3, [order(SULFUR, 20, 5, WOOD)]), // same price, other currency -> kept
		vendy(4, [order(SULFUR, 10)]),
		vendy(5, [order(SULFUR, 30)]),
		vendy(6, [order(SULFUR, 40)]),
		vendy(7, [order(SULFUR, 50)]),
		vendy(8, [order(SULFUR, 60)]),
	];
	const picks = findOptions(markers, SULFUR);
	assert.equal(picks.length, 5);
	assert.deepEqual(
		picks.map((p) => [p.order.costPerItem, p.order.currencyId]),
		[
			[10, SCRAP],
			[20, SCRAP],
			[20, WOOD],
			[30, SCRAP],
			[40, SCRAP],
		],
	);
});

test("empty/missing markers are safe everywhere", () => {
	assert.deepEqual(specificOrders(null, SULFUR, SCRAP), []);
	assert.deepEqual(direktOrders([], SULFUR), []);
	assert.deepEqual(findOptions([vendy(1, undefined)], SULFUR), []);
});
