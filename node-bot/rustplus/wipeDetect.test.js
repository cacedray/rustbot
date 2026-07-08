const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	wipeStateFromInfo,
	isCompleteWipeState,
	hasWipeHappened,
} = require("./wipeDetect.js");

const info = (wipeTime, seed, mapSize) => ({ wipeTime, seed, mapSize });

test("wipeStateFromInfo stringifies the fingerprint", () => {
	assert.deepEqual(wipeStateFromInfo(info(1751500000, 12345, 4250)), {
		wipeTime: "1751500000",
		seed: "12345",
		mapSize: "4250",
	});
});

test("wipeStateFromInfo tolerates missing optional fields (seed is optional)", () => {
	assert.deepEqual(wipeStateFromInfo({ wipeTime: 5, mapSize: 3000 }), {
		wipeTime: "5",
		seed: "0",
		mapSize: "3000",
	});
});

test("wipeStateFromInfo without info is null", () => {
	assert.equal(wipeStateFromInfo(null), null);
	assert.equal(wipeStateFromInfo(undefined), null);
});

test("isCompleteWipeState: {} (backend before first persist) is incomplete", () => {
	assert.equal(isCompleteWipeState({}), false);
	assert.equal(isCompleteWipeState(null), false);
	assert.equal(isCompleteWipeState({ wipeTime: "1" }), false);
	assert.equal(
		isCompleteWipeState({ wipeTime: "1", seed: "2", mapSize: "3" }),
		true,
	);
});

test("no baseline is never a wipe (first run adopts silently)", () => {
	const current = wipeStateFromInfo(info(100, 1, 3500));
	assert.equal(hasWipeHappened(null, current), false);
	assert.equal(hasWipeHappened({}, current), false);
	assert.equal(hasWipeHappened(undefined, current), false);
});

test("unreadable current info is never a wipe", () => {
	const stored = wipeStateFromInfo(info(100, 1, 3500));
	assert.equal(hasWipeHappened(stored, null), false);
});

test("identical fingerprint is not a wipe (server restarts don't trigger)", () => {
	const stored = wipeStateFromInfo(info(100, 1, 3500));
	const current = wipeStateFromInfo(info(100, 1, 3500));
	assert.equal(hasWipeHappened(stored, current), false);
});

test("new wipeTime is a wipe", () => {
	assert.equal(
		hasWipeHappened(
			wipeStateFromInfo(info(100, 1, 3500)),
			wipeStateFromInfo(info(200, 1, 3500)),
		),
		true,
	);
});

test("new seed or mapSize is a wipe even when wipeTime is stuck", () => {
	const stored = wipeStateFromInfo(info(0, 1, 3500));
	assert.equal(hasWipeHappened(stored, wipeStateFromInfo(info(0, 2, 3500))), true);
	assert.equal(hasWipeHappened(stored, wipeStateFromInfo(info(0, 1, 4000))), true);
});

test("fingerprint survives a backend JSON round-trip", () => {
	const stored = JSON.parse(JSON.stringify(wipeStateFromInfo(info(100, 1, 3500))));
	assert.equal(hasWipeHappened(stored, wipeStateFromInfo(info(100, 1, 3500))), false);
	assert.equal(hasWipeHappened(stored, wipeStateFromInfo(info(101, 1, 3500))), true);
});
