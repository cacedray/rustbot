const { test } = require("node:test");
const assert = require("node:assert/strict");
const { formatDuration, wipeMessage } = require("./timeFormat.js");

const H = 3600 * 1000;
const D = 24 * H;

test("formatDuration shows days+hours when >= a day", () => {
	assert.equal(formatDuration(3 * D + 4 * H), "3d 4h");
	assert.equal(formatDuration(1 * D), "1d 0h");
});

test("formatDuration shows hours+minutes under a day", () => {
	assert.equal(formatDuration(5 * H + 12 * 60 * 1000), "5h 12m");
	assert.equal(formatDuration(8 * 60 * 1000), "8m");
	assert.equal(formatDuration(0), "0m");
});

test("formatDuration is sign-insensitive", () => {
	assert.equal(formatDuration(-2 * H - 30 * 60 * 1000), "2h 30m");
});

test("wipeMessage reports last and next when both present", () => {
	const now = Date.parse("2026-06-13T17:00:00.000Z");
	const msg = wipeMessage("2026-06-04T17:50:25.376Z", "2026-06-20T17:00:00.000Z", now);
	assert.match(msg, /^Last wipe \d+d \d+h ago \| next in \d+d \d+h$/);
});

test("wipeMessage with only last wipe", () => {
	const now = Date.parse("2026-06-13T17:00:00.000Z");
	assert.equal(
		wipeMessage("2026-06-13T13:00:00.000Z", null, now),
		"Last wipe 4h 0m ago",
	);
});

test("wipeMessage drops a next wipe that's already past", () => {
	const now = Date.parse("2026-06-13T17:00:00.000Z");
	const msg = wipeMessage("2026-06-10T17:00:00.000Z", "2026-06-12T17:00:00.000Z", now);
	assert.equal(msg, "Last wipe 3d 0h ago");
});

test("wipeMessage handles missing/invalid data", () => {
	assert.equal(wipeMessage(null, null), "Wipe info not available for this server.");
	assert.equal(wipeMessage("not-a-date", null), "Wipe info not available for this server.");
});
