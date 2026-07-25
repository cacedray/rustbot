const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	realMinutesPerGameHour,
	hoursUntil,
	isDaytime,
	nextSunEvent,
	formatClock,
	timeLine,
} = require("./gameClock.js");

// Real AppTime payload measured on prod 2026-07-26 (Rustafied EU Long): the
// clock advanced 0.4388 in-game hours in 3.017 real minutes = 6.88 real min per
// in-game hour, which is what timeScale 0.485 on an 80-minute nominal day
// works out to. Nothing here is invented — see gameClock.js.
const LIVE_DAY = {
	time: 10.676,
	sunrise: 7.471,
	sunset: 19.775,
	dayLengthMinutes: 80,
	timeScale: 0.485,
};

test("the rate comes from timeScale, not the nominal cycle length", () => {
	// 80/24 = 3.33 nominal; at scale 0.485 the clock really crawls at 6.87.
	assert.equal(realMinutesPerGameHour(LIVE_DAY).toFixed(2), "6.87");
	// Which matches what was actually measured on the server to within 0.2%.
	const measured = 3.01712 / 0.438848;
	assert.ok(Math.abs(realMinutesPerGameHour(LIVE_DAY) - measured) / measured < 0.005);
});

test("a payload without timeScale falls back to the uniform cycle", () => {
	assert.equal(realMinutesPerGameHour({ dayLengthMinutes: 60 }), 2.5);
	assert.equal(realMinutesPerGameHour({ dayLengthMinutes: 80 }), 80 / 24);
	// No usable payload at all -> Rust's 60-minute default, never NaN/Infinity.
	assert.equal(realMinutesPerGameHour({}), 2.5);
	assert.equal(realMinutesPerGameHour(null), 2.5);
	assert.equal(realMinutesPerGameHour({ dayLengthMinutes: 0, timeScale: 0 }), 2.5);
});

test("hoursUntil wraps midnight", () => {
	assert.equal(hoursUntil(10, 19.5), 9.5);
	assert.equal(hoursUntil(23, 7), 8);
	assert.equal(hoursUntil(7, 7), 0);
	assert.equal(hoursUntil(0.5, 23.5), 23);
});

test("daylight is [sunrise, sunset), same as Rust", () => {
	assert.equal(isDaytime(LIVE_DAY), true);
	assert.equal(isDaytime({ ...LIVE_DAY, time: 7.471 }), true); // sunrise itself
	assert.equal(isDaytime({ ...LIVE_DAY, time: 19.775 }), false); // sunset itself
	assert.equal(isDaytime({ ...LIVE_DAY, time: 3 }), false);
	assert.equal(isDaytime({ ...LIVE_DAY, time: 21 }), false);
});

test("next event: sunset while it's day, in real minutes", () => {
	const next = nextSunEvent(LIVE_DAY);
	assert.equal(next.kind, "sunset");
	assert.equal(next.at, 19.775);
	assert.equal(next.gameHours.toFixed(3), "9.099");
	// 9.099 in-game hours x 6.87 real min = ~62.5 min. The OLD math said
	// (9.099/24)*60 = 23 min — that 2.7x error is the reported bug.
	assert.equal(Math.round(next.realMinutes), 63);
});

test("next event: sunrise while it's night, across midnight", () => {
	const night = { ...LIVE_DAY, time: 23.5, timeScale: 2 };
	const next = nextSunEvent(night);
	assert.equal(next.kind, "sunrise");
	assert.equal(next.gameHours.toFixed(3), "7.971");
	// Night runs FASTER, so the same 8 in-game hours are far fewer real ones.
	assert.equal(Math.round(next.realMinutes), 13);
});

test("formatClock renders the in-game hour, and midnight is 00:00", () => {
	assert.equal(formatClock(0), "00:00");
	assert.equal(formatClock(10.676), "10:41");
	assert.equal(formatClock(19.775), "19:47");
	assert.equal(formatClock(23.999), "00:00"); // not 24:00
	assert.equal(formatClock(24), "00:00");
	assert.equal(formatClock(-1), "23:00");
	assert.equal(formatClock(undefined), "??:??");
});

test("timeLine is one chat line naming the event and when it lands", () => {
	assert.equal(timeLine(LIVE_DAY), "10:41 - 63min till sunset (19:47)");
	// 10.47 in-game hours to sunrise, but at scale 2 that's 1.67 real min each.
	assert.equal(
		timeLine({ ...LIVE_DAY, time: 21, timeScale: 2 }),
		"21:00 - 17min till sunrise (07:28)",
	);
});

test("timeLine degrades instead of printing NaN", () => {
	assert.match(timeLine(null), /didn't answer/);
	assert.match(timeLine({}), /didn't answer/);
	// Time but no sun data: still answer with the clock.
	assert.equal(timeLine({ time: 12.5 }), "12:30 in game.");
});

test("an event about to happen never reads as 0min", () => {
	const next = nextSunEvent({ ...LIVE_DAY, time: 19.774 });
	assert.ok(next.realMinutes < 0.1);
	assert.match(timeLine({ ...LIVE_DAY, time: 19.774 }), /1min till sunset/);
});
