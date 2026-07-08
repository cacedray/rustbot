const { test } = require("node:test");
const assert = require("node:assert/strict");
const { gridRef, offMapPosition, markerPosition } = require("./mapCoords.js");

// Behavior snapshot of RustPlusBot.mapCoords / mapCoordsInMap / mapCoordsOutMap:
// these exact outputs are what players
// see in chat, locked before the MarkerFeed refactor.

test("gridRef: known positions on a 4500 map (30x30 grids)", () => {
	// Bottom-left corner cell: col A, bottom row = 30-1-29... y=0 -> row 0 -> "A29".
	assert.equal(gridRef(0, 0, 4500), "A29");
	// Top-left: y just under the top edge -> row 29 -> "A0".
	assert.equal(gridRef(0, 4499, 4500), "A0");
	// One cell in: x=700 -> col 4 (E), y=700 -> row 4 -> 30-1-4 = "E25".
	assert.equal(gridRef(700, 700, 4500), "E25");
	// Cell boundaries: x=150 is col 1 (B).
	assert.equal(gridRef(150, 0, 4500), "B29");
});

test("gridRef: columns past Z get the double-letter prefix", () => {
	// col 26 -> "AA", col 27 -> "AB" (x = col * 150).
	assert.equal(gridRef(26 * 150, 0, 4500), "AA29");
	assert.equal(gridRef(27 * 150, 0, 4500), "AB29");
});

test("offMapPosition: nine-sector naming", () => {
	const size = 4000;
	assert.equal(offMapPosition(-100, -100, size), "Bottom Left");
	assert.equal(offMapPosition(2000, -100, size), "Bottom Middle");
	assert.equal(offMapPosition(4200, 4200, size), "Top Right");
	assert.equal(offMapPosition(-100, 2000, size), "Middle Left");
	assert.equal(offMapPosition(2000, 3900, size), "Top Middle");
});

test("markerPosition: inside the map -> grid ref, outside -> sector", () => {
	assert.equal(markerPosition({ x: "700", y: "700" }, "4500"), "E25");
	// Cargo out on the ocean (negative x).
	assert.equal(markerPosition({ x: "-500", y: "2000" }, "4500"), "Middle Left");
	// Exactly on the edge counts as outside (0 < x fails).
	assert.equal(markerPosition({ x: "0", y: "2000" }, "4500"), "Middle Left");
});

// --- isOffMap (heli despawn / deep-sea heuristics) ---
const { isOffMap } = require("./mapCoords.js");

test("isOffMap: inside the playable square is false", () => {
	assert.equal(isOffMap({ x: 1500, y: 1500 }, 3000), false);
	assert.equal(isOffMap({ x: 1, y: 2999 }, 3000), false);
});

test("isOffMap: beyond any edge is true (matches markerPosition's fallback)", () => {
	assert.equal(isOffMap({ x: -250, y: 1500 }, 3000), true);
	assert.equal(isOffMap({ x: 3400, y: 1500 }, 3000), true);
	assert.equal(isOffMap({ x: 1500, y: -10 }, 3000), true);
	assert.equal(isOffMap({ x: 1500, y: 3001 }, 3000), true);
	// exactly on the boundary counts as off-map, same as markerPosition
	assert.equal(isOffMap({ x: 0, y: 1500 }, 3000), true);
	assert.equal(isOffMap({ x: 1500, y: 3000 }, 3000), true);
});

test("isOffMap: unknown coords or size never claim off-map", () => {
	assert.equal(isOffMap(null, 3000), false);
	assert.equal(isOffMap({ x: 100, y: 100 }, undefined), false);
	assert.equal(isOffMap({}, 3000), false);
});
