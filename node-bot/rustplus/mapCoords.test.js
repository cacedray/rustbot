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

// --- parseGridRef (!tgnew <grid>) ---
const { parseGridRef, CELL_SIZE } = require("./mapCoords.js");

test("parseGridRef: named cells resolve to their center", () => {
	// E25 on a 4500 map: col 4, row 4 -> center (675, 675).
	assert.deepEqual(parseGridRef("E25", 4500), { x: 675, y: 675 });
	assert.equal(gridRef(675, 675, 4500), "E25");
	// Case-insensitive and whitespace-tolerant — chat input.
	assert.deepEqual(parseGridRef(" e25 ", 4500), { x: 675, y: 675 });
	// Corners: A29 bottom-left, A0 top-left (row 0 is the bottom, numbers
	// count down from the top — see gridRef).
	assert.deepEqual(parseGridRef("A29", 4500), { x: 75, y: 75 });
	assert.deepEqual(parseGridRef("A0", 4500), { x: 75, y: 4425 });
	// Double-letter columns past Z.
	assert.deepEqual(parseGridRef("AA29", 4500), { x: 26 * 150 + 75, y: 75 });
});

test("parseGridRef: round-trips every cell gridRef can name", () => {
	const size = 4250; // not a multiple of 150 — the ragged-edge case
	const grds = Math.floor(size / CELL_SIZE);
	for (let col = 0; col < grds; col++) {
		for (let row = 0; row < grds; row++) {
			const ref = gridRef(col * CELL_SIZE + 10, row * CELL_SIZE + 10, size);
			const back = parseGridRef(ref, size);
			assert.ok(back, `${ref} should parse`);
			assert.equal(gridRef(back.x, back.y, size), ref);
		}
	}
});

test("parseGridRef: refs that name no cell on this map -> null", () => {
	assert.equal(parseGridRef("E30", 4500), null); // rows are 0..29
	assert.equal(parseGridRef("AZ5", 4500), null); // column past the map edge
	assert.equal(parseGridRef("BA5", 4500), null); // gridRef never emits a non-A prefix
	assert.equal(parseGridRef("E", 4500), null);
	assert.equal(parseGridRef("25", 4500), null);
	assert.equal(parseGridRef("E2 5", 4500), null);
	assert.equal(parseGridRef("", 4500), null);
	assert.equal(parseGridRef(null, 4500), null);
	assert.equal(parseGridRef("E25", null), null);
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
