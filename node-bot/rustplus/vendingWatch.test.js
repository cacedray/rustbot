const { test } = require("node:test");
const assert = require("node:assert/strict");
const { diffWatchedListings } = require("./vendingWatch.js");

const vendy = (id, orders) => ({ id, type: 3, sellOrders: orders });
const order = (itemId, stock, cost = 10, currencyId = -932201673) => ({
	itemId,
	amountInStock: stock,
	costPerItem: cost,
	currencyId,
});

test("announces a watched item that is newly listed", () => {
	const markers = [vendy(1, [order(69, 5)]), vendy(2, [order(99, 5)])];
	const { newListings, nextSeen } = diffWatchedListings(markers, new Set([69]), new Set());
	assert.equal(newListings.length, 1);
	assert.equal(newListings[0].markerId, 1);
	assert.ok(nextSeen.has("1|69"));
	assert.ok(!nextSeen.has("2|99")); // not watched
});

test("does not re-announce an already-seen listing", () => {
	const markers = [vendy(1, [order(69, 5)])];
	const seen = new Set(["1|69"]);
	const { newListings } = diffWatchedListings(markers, new Set([69]), seen);
	assert.equal(newListings.length, 0);
});

test("ignores out-of-stock listings (and drops them from seen)", () => {
	const markers = [vendy(1, [order(69, 0)])];
	const { newListings, nextSeen } = diffWatchedListings(markers, new Set([69]), new Set());
	assert.equal(newListings.length, 0);
	assert.ok(!nextSeen.has("1|69"));
});

test("re-announces after a sellout then restock", () => {
	const watched = new Set([69]);
	// listed
	let r = diffWatchedListings([vendy(1, [order(69, 5)])], watched, new Set());
	assert.equal(r.newListings.length, 1);
	// sold out -> key leaves seen
	r = diffWatchedListings([vendy(1, [order(69, 0)])], watched, r.nextSeen);
	assert.equal(r.newListings.length, 0);
	assert.ok(!r.nextSeen.has("1|69"));
	// restocked -> announced again
	r = diffWatchedListings([vendy(1, [order(69, 5)])], watched, r.nextSeen);
	assert.equal(r.newListings.length, 1);
});

test("ignores non-vending markers and empty input", () => {
	const markers = [{ id: 3, type: 8 }, { id: 4, type: 3 }];
	const { newListings } = diffWatchedListings(markers, new Set([69]), new Set());
	assert.equal(newListings.length, 0);
	assert.deepEqual(diffWatchedListings(null, new Set([69]), new Set()).newListings, []);
});
