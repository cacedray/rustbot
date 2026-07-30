const test = require("node:test");
const assert = require("node:assert");
const { parseMonuments, kindOf, labelFor } = require("./rustmapsMonuments.js");

const SIZE = 4500;
const body = (monuments, size = SIZE) => ({ data: { size, monuments } });
const at = (type, x, y) => ({ type, coordinates: { x, y } });

// --- kind matching --------------------------------------------------------

test("every water well and god rock variant is matched", () => {
	// The real type names from a live 4500 map, 2026-07-30.
	for (const t of ["Water Well A", "Water Well B", "Water Well C", "Water Well D", "Water Well E"]) {
		assert.strictEqual(kindOf(t), "waterwell", t);
	}
	for (const t of ["Tiny God Rock", "Medium God Rock", "Large God Rock"]) {
		assert.strictEqual(kindOf(t), "godrock", t);
	}
});

test("neighbouring rock families are deliberately not included", () => {
	// Same response, same family, but not what was asked for. Pinned so adding
	// them later is a conscious act rather than an accident.
	assert.strictEqual(kindOf("Anvil Rock"), null);
	assert.strictEqual(kindOf("3 Wall Rock"), null);
	assert.strictEqual(kindOf("Iceberg 2"), null);
});

test("ordinary monuments are not matched", () => {
	for (const t of ["Launch Site", "Outpost", "Water Treatment", "Powerplant", ""]) {
		assert.strictEqual(kindOf(t), null, t);
	}
});

test("Water Treatment is not mistaken for a water well", () => {
	// The guard is a \b-anchored prefix, not a substring: "Water Treatment"
	// starts with "Water" and must not match.
	assert.strictEqual(kindOf("Water Treatment"), null);
});

test("labels drop the well variant letter but keep the rock size", () => {
	assert.strictEqual(labelFor("Water Well C"), "Water Well");
	assert.strictEqual(labelFor("Large God Rock"), "Large God Rock");
	assert.strictEqual(labelFor("Tiny God Rock"), "Tiny God Rock");
});

// --- coordinate transform -------------------------------------------------

test("centred rustmaps coordinates become rust+ world coordinates", () => {
	// Launch Site on the verified map: rustmaps 821,983 -> rust+ 3071,3233.
	// Same arithmetic, applied to a well.
	const out = parseMonuments(body([at("Water Well A", 821, 983)]), SIZE);
	assert.deepStrictEqual(out, [
		{ kind: "waterwell", label: "Water Well", x: 3071, y: 3233 },
	]);
});

test("negative coordinates land in the lower half of the world", () => {
	const out = parseMonuments(body([at("Large God Rock", -2250, -2250)]), SIZE);
	assert.deepStrictEqual(out[0].x, 0);
	assert.deepStrictEqual(out[0].y, 0);
});

test("the offset follows OUR map size, not a hardcoded 4500", () => {
	const out = parseMonuments(body([at("Water Well A", 0, 0)], 3000), 3000);
	assert.strictEqual(out[0].x, 1500);
	assert.strictEqual(out[0].y, 1500);
});

test("no Y flip: two wells keep their relative order on both axes", () => {
	const out = parseMonuments(
		body([at("Water Well A", -100, -100), at("Water Well B", 100, 100)]),
		SIZE,
	);
	assert.ok(out[0].y < out[1].y, "y must not be inverted");
	assert.ok(out[0].x < out[1].x);
});

// --- refusing the wrong world --------------------------------------------

test("a body describing a different map size yields nothing", () => {
	// Same failure mode sameWorld() guards for the overlay: one IP hosts several
	// Rust worlds, and another map's wells would render perfectly and be wrong.
	assert.deepStrictEqual(parseMonuments(body([at("Water Well A", 0, 0)], 3750), SIZE), []);
});

test("a body with no size at all is trusted (older shape)", () => {
	const out = parseMonuments({ data: { monuments: [at("Water Well A", 0, 0)] } }, SIZE);
	assert.strictEqual(out.length, 1);
});

// --- degrading rather than throwing ---------------------------------------

test("junk shapes yield an empty list, never a throw", () => {
	for (const junk of [null, undefined, {}, { data: null }, { data: {} }, { data: { monuments: "no" } }]) {
		assert.deepStrictEqual(parseMonuments(junk, SIZE), []);
	}
});

test("a missing or unusable map size yields nothing", () => {
	assert.deepStrictEqual(parseMonuments(body([at("Water Well A", 0, 0)]), 0), []);
	assert.deepStrictEqual(parseMonuments(body([at("Water Well A", 0, 0)]), null), []);
});

test("individually malformed entries are skipped, good ones survive", () => {
	const out = parseMonuments(
		body([
			at("Water Well A", 0, 0),
			null,
			{ type: "Water Well B" }, // no coordinates
			{ type: "Water Well C", coordinates: { x: "nope", y: 1 } },
			at("Tiny God Rock", 10, 10),
		]),
		SIZE,
	);
	assert.strictEqual(out.length, 2);
	assert.deepStrictEqual(
		out.map((m) => m.kind),
		["waterwell", "godrock"],
	);
});

test("the real map's counts come through: 6 wells, 25 god rocks", () => {
	// Shape-accurate stand-in for the live payload (190 monuments, of which
	// these are the ones we surface).
	const monuments = [];
	for (const t of ["Water Well A", "Water Well A", "Water Well B", "Water Well C", "Water Well D", "Water Well E"]) {
		monuments.push(at(t, 0, 0));
	}
	for (let i = 0; i < 19; i++) monuments.push(at("Tiny God Rock", i, i));
	for (let i = 0; i < 4; i++) monuments.push(at("Medium God Rock", i, i));
	for (let i = 0; i < 2; i++) monuments.push(at("Large God Rock", i, i));
	monuments.push(at("Launch Site", 5, 5), at("Anvil Rock", 6, 6));

	const out = parseMonuments(body(monuments), SIZE);
	assert.strictEqual(out.filter((m) => m.kind === "waterwell").length, 6);
	assert.strictEqual(out.filter((m) => m.kind === "godrock").length, 25);
	assert.strictEqual(out.length, 31);
});
