const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	mainCurrencies,
	unitPrice,
	undercutPrice,
	competeMarket,
	competeLines,
} = require("./competeLookup.js");

// The real paymentIds.json shape (name -> id as a string).
const PAYMENTS = [
	{ name: "sulfur", itemId: "-1157596551" },
	{ name: "diesel", itemId: "1568388703" },
	{ name: "crude", itemId: "-321733511" },
	{ name: "scrap", itemId: "-932201673" },
	{ name: "hqm", itemId: "317398316" },
	{ name: "pipes", itemId: "95950017" },
];
const CUR = mainCurrencies(PAYMENTS);
const SCRAP = "-932201673";
const SULFUR = "-1157596551";
const HQM = "317398316";
const PIPES = "95950017";

const MP5 = 1318558775;

// A vending marker with the given sell orders; ids/coords only matter for the
// "which shop" answer.
let nextId = 1;
function vendy(orders, id = nextId++) {
	return { id, type: 3, x: 100, y: 200, sellOrders: orders };
}
function order(over = {}) {
	return {
		itemId: MP5,
		quantity: 1,
		currencyId: SCRAP,
		costPerItem: 100,
		amountInStock: 3,
		...over,
	};
}
const grid = (m) => "G" + m.id;

test("mainCurrencies resolves the main names, in market order, ignoring the rest", () => {
	assert.deepEqual(
		CUR.map((c) => c.name),
		["scrap", "sulfur", "hqm", "crude", "diesel"],
	);
	// pipes is in paymentIds.json but is not a market currency here
	assert.equal(
		CUR.find((c) => c.name === "pipes"),
		undefined,
	);
	assert.deepEqual(mainCurrencies([]), []);
	assert.deepEqual(mainCurrencies(null), []);
});

test("unitPrice divides a bulk listing out to the per-item price", () => {
	assert.equal(unitPrice({ quantity: 2, costPerItem: 300 }), 150);
	assert.equal(unitPrice({ quantity: 1, costPerItem: 100 }), 100);
	// A missing / zero quantity is one item, not a divide-by-zero.
	assert.equal(unitPrice({ costPerItem: 40 }), 40);
	assert.equal(unitPrice({ quantity: 0, costPerItem: 40 }), 40);
});

test("undercutPrice goes 5% under, always in whole units and always cheaper", () => {
	assert.equal(undercutPrice(100), 95);
	assert.equal(undercutPrice(500), 475);
	// 5% of 10 rounds down to 9 — never back up to the price it beats.
	assert.equal(undercutPrice(10), 9);
	assert.equal(undercutPrice(2), 1);
	// Fractional (bulk-derived) prices still land strictly below.
	assert.equal(undercutPrice(33.5), 31);
	assert.equal(undercutPrice(1.5), 1);
	// Nothing left to undercut.
	assert.equal(undercutPrice(1), null);
	assert.equal(undercutPrice(0), null);
});

test("competeMarket takes the cheapest per currency and counts the listings", () => {
	const markers = [
		vendy([order({ costPerItem: 120 })]),
		vendy([order({ costPerItem: 100 })]),
		vendy([order({ currencyId: SULFUR, costPerItem: 500 })]),
	];
	const m = competeMarket(markers, MP5, CUR);
	assert.equal(m.shops, 3);
	assert.deepEqual(
		m.rows.map((r) => [r.name, r.unit, r.listings, r.undercut]),
		[
			["scrap", 100, 2, 95],
			["sulfur", 500, 1, 475],
		],
	);
	// Cheapest listing's shop is the one reported, not the first seen.
	assert.equal(m.rows[0].marker.id, markers[1].id);
});

test("a bulk listing competes at its per-item price", () => {
	// 2 for 150 (75 each) beats 1 for 100.
	const markers = [
		vendy([order({ costPerItem: 100 })]),
		vendy([order({ quantity: 2, costPerItem: 150 })]),
	];
	const m = competeMarket(markers, MP5, CUR);
	assert.equal(m.rows[0].unit, 75);
	assert.equal(m.rows[0].undercut, 71);
});

test("out of stock, other items, and blueprints are not the market", () => {
	const markers = [
		vendy([order({ amountInStock: 0, costPerItem: 1 })]), // sold out
		vendy([order({ itemId: 999, costPerItem: 2 })]), // different item
		vendy([order({ itemIsBlueprint: true, costPerItem: 3 })]), // the BP, not the gun
		vendy([order({ costPerItem: 100 })]),
	];
	const m = competeMarket(markers, MP5, CUR);
	assert.equal(m.shops, 1);
	assert.deepEqual(
		m.rows.map((r) => [r.name, r.unit]),
		[["scrap", 100]],
	);
});

test("off-market currencies count as shops but never as a price to beat", () => {
	const markers = [
		vendy([order({ currencyId: PIPES, costPerItem: 5 })]),
		vendy([order({ currencyId: SCRAP, currencyIsBlueprint: true, costPerItem: 5 })]),
	];
	const m = competeMarket(markers, MP5, CUR);
	assert.equal(m.shops, 2);
	assert.equal(m.otherOnly, 2);
	assert.deepEqual(m.rows, []);
});

test("rows lead with the busiest currency, ties by market order", () => {
	const markers = [
		vendy([order({ currencyId: HQM, costPerItem: 25 })]),
		vendy([order({ currencyId: SULFUR, costPerItem: 500 })]),
		vendy([order({ currencyId: SULFUR, costPerItem: 600 })]),
		vendy([order({ costPerItem: 100 })]),
	];
	const m = competeMarket(markers, MP5, CUR);
	assert.deepEqual(
		m.rows.map((r) => r.name),
		["sulfur", "scrap", "hqm"], // sulfur has 2; scrap before hqm on the tie
	);
});

test("competeLines renders cheapest + undercut, one line each", () => {
	const markers = [
		vendy([order({ costPerItem: 118 })], 12),
		vendy([order({ currencyId: SULFUR, costPerItem: 450 })], 9),
	];
	const lines = competeLines("MP5A4", competeMarket(markers, MP5, CUR), grid);
	assert.deepEqual(lines, [
		"MP5A4 - 2 shops selling. Cheapest each: 118 scrap (G12), 450 sulfur (G9)",
		"Undercut at: 112 scrap, 427 sulfur (5% under, per item)",
	]);
});

test("competeLines: nothing listed, and listed only in odd currencies", () => {
	assert.deepEqual(competeLines("MP5A4", competeMarket([], MP5, CUR), grid), [
		"Nobody is selling MP5A4 right now - you set the price.",
	]);

	const odd = competeMarket([vendy([order({ currencyId: PIPES })])], MP5, CUR);
	assert.deepEqual(competeLines("MP5A4", odd, grid), [
		"MP5A4 - 1 shop has it, none priced in scrap/sulfur/hqm/crude/diesel. Name your price.",
	]);
});

test("competeLines says so when the market is already at 1", () => {
	const m = competeMarket([vendy([order({ costPerItem: 1 })], 4)], MP5, CUR);
	assert.deepEqual(competeLines("Wood", m, grid), [
		"Wood - 1 shop selling. Cheapest each: 1 scrap (G4)",
		"Already at rock bottom - can't undercut Wood.",
	]);
});

test("every rendered line stays inside Rust's ~128 char chat limit", () => {
	// All five currencies at once, from a long-named item.
	const markers = [
		vendy([order({ costPerItem: 1234 })], 111),
		vendy([order({ currencyId: SULFUR, costPerItem: 5678 })], 222),
		vendy([order({ currencyId: HQM, costPerItem: 910 })], 333),
		vendy([order({ currencyId: "-321733511", costPerItem: 1112 })], 444),
		vendy([order({ currencyId: "1568388703", costPerItem: 1314 })], 555),
	];
	const lines = competeLines(
		"Military Flame Thrower",
		competeMarket(markers, MP5, CUR),
		grid,
	);
	for (const line of lines) assert.ok(line.length <= 128, line);
	// Split happened rather than truncating: every currency is still named.
	const all = lines.join(" ");
	for (const name of ["scrap", "sulfur", "hqm", "crude", "diesel"]) {
		assert.ok(all.includes(name), name);
	}
});

test("fractional per-item prices keep one decimal instead of rounding away", () => {
	const m = competeMarket([vendy([order({ quantity: 2, costPerItem: 67 })], 7)], MP5, CUR);
	const lines = competeLines("MP5A4", m, grid);
	assert.match(lines[0], /33\.5 scrap \(G7\)/);
	assert.match(lines[1], /Undercut at: 31 scrap/);
});
