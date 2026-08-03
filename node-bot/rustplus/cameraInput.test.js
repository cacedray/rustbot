const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	BUTTONS,
	CONTROL_FLAGS,
	buttonsFromNames,
	describeControlFlags,
	clampDelta,
	shouldExpire,
	allowInput,
} = require("./cameraInput.js");

test("buttonsFromNames ORs the named buttons together", () => {
	assert.equal(buttonsFromNames(["FORWARD"]), 2);
	assert.equal(buttonsFromNames(["FORWARD", "SPRINT"]), 2 | 128);
	assert.equal(buttonsFromNames(["FORWARD", "LEFT", "JUMP"]), 2 | 8 | 32);
});

test("buttonsFromNames is case- and whitespace-insensitive", () => {
	assert.equal(buttonsFromNames([" forward ", "Sprint"]), BUTTONS.FORWARD | BUTTONS.SPRINT);
});

test("buttonsFromNames ignores junk instead of throwing (it is fed from a query string)", () => {
	assert.equal(buttonsFromNames(["NOPE", 7, null, undefined, "FORWARD"]), BUTTONS.FORWARD);
	assert.equal(buttonsFromNames([]), 0);
	assert.equal(buttonsFromNames("FORWARD"), 0);
	assert.equal(buttonsFromNames(null), 0);
});

test("buttonsFromNames keeps FIRE_THIRD's high bit intact", () => {
	assert.equal(buttonsFromNames(["FIRE_THIRD"]), 134217728);
});

test("describeControlFlags reads a static CCTV camera", () => {
	const d = describeControlFlags(0);
	assert.equal(d.kind, "static");
	assert.equal(d.canMove, false);
	assert.equal(d.canLook, false);
});

test("describeControlFlags reads a movable camera as mobile", () => {
	const d = describeControlFlags(CONTROL_FLAGS.MOVEMENT | CONTROL_FLAGS.MOUSE);
	assert.equal(d.kind, "mobile");
	assert.equal(d.canMove, true);
	assert.equal(d.canLook, true);
	assert.equal(d.crosshair, false);
});

test("describeControlFlags calls anything with a crosshair a turret, even if it moves", () => {
	const d = describeControlFlags(CONTROL_FLAGS.MOVEMENT | CONTROL_FLAGS.CROSSHAIR);
	assert.equal(d.kind, "turret");
	assert.equal(d.canMove, true);
});

test("describeControlFlags survives a missing/garbage flag field", () => {
	assert.equal(describeControlFlags(undefined).raw, 0);
	assert.equal(describeControlFlags(NaN).kind, "static");
});

test("clampDelta bounds a browser drag to the look limit", () => {
	assert.equal(clampDelta(5), 5);
	assert.equal(clampDelta(9999), 50);
	assert.equal(clampDelta(-9999), -50);
	assert.equal(clampDelta(0), 0);
});

test("clampDelta treats non-numbers as no movement", () => {
	assert.equal(clampDelta("40"), 0);
	assert.equal(clampDelta(undefined), 0);
	assert.equal(clampDelta(Infinity), 0);
});

test("shouldExpire only fires once the idle window has fully elapsed", () => {
	assert.equal(shouldExpire(1000, 1000 + 19999, 20000), false);
	assert.equal(shouldExpire(1000, 1000 + 20000, 20000), true);
});

test("shouldExpire treats a never-touched session as expired so a failed subscribe cannot leak", () => {
	assert.equal(shouldExpire(null, 5000, 20000), true);
	assert.equal(shouldExpire(undefined, 5000, 20000), true);
});

test("allowInput lets the first send through and then rate limits", () => {
	assert.equal(allowInput(null, 1000, 100), true);
	assert.equal(allowInput(1000, 1050, 100), false);
	assert.equal(allowInput(1000, 1100, 100), true);
});
