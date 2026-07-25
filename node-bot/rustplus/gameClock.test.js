const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	RateCurve,
	hoursUntil,
	isDaytime,
	fallbackRate,
	fallbackRateAt,
	currentRate,
	nextSunEvent,
	formatClock,
	timeLine,
} = require("./gameClock.js");

// Server settings as reported by BOTH prod servers on 2026-07-26. dayLength 80
// is the DAYLIGHT stretch: measured, sunrise->sunset took ~80 real minutes and
// the 11.69-hour night took 9.7.
const SRV = { sunrise: 7.453, sunset: 19.761, dayLengthMinutes: 80, timeScale: 1 };
const at = (time) => ({ ...SRV, time });

// The real prod capture: 48 consecutive getTime samples off Rustopia on
// 2026-07-26, [in-game hour, ms since the first sample]. One full cycle —
// midday, the dusk acceleration, the entire night, dawn. Not synthesised;
// this is the data the whole module was designed against.
const LIVE = [
	[13.824, 0], [13.976, 60393], [14.127, 120849], [14.278, 181308],
	[14.430, 241722], [14.581, 302076], [14.732, 362536], [14.882, 422943],
	[15.032, 483321], [15.181, 543777], [15.331, 604167], [15.479, 664632],
	[15.628, 725133], [15.775, 785519], [15.921, 846006], [16.069, 906509],
	[16.216, 966954], [16.361, 1027373], [16.506, 1087783], [16.650, 1148228],
	[16.794, 1208603], [16.938, 1269014], [17.082, 1329403], [17.224, 1389937],
	[17.366, 1450317], [17.506, 1510710], [17.647, 1571170], [17.792, 1631561],
	[17.937, 1692021], [18.082, 1752363], [18.359, 1812767], [18.794, 1873228],
	[19.229, 1933691], [19.760, 1994063], [21.058, 2054485], [22.364, 2114870],
	[23.683, 2175368], [1.143, 2235739], [2.702, 2298142], [4.220, 2358526],
	[5.404, 2418987], [6.205, 2479447], [7.012, 2539850], [7.752, 2600258],
	[8.093, 2660663], [8.430, 2721144], [8.767, 2781509], [8.954, 2841900],
];

const learned = () => {
	const c = new RateCurve();
	for (const [h, t] of LIVE) c.note(h, t);
	return c;
};

test("the learned curve reproduces the 10x day/night swing", () => {
	const c = learned();
	// Midday crawls (~6.6 real min per in-game hour), the night races (~0.7).
	assert.ok(c.rateAt(14) > 6 && c.rateAt(14) < 7.5, String(c.rateAt(14)));
	assert.ok(c.rateAt(2) > 0.5 && c.rateAt(2) < 1.1, String(c.rateAt(2)));
	// A rate this uneven is exactly what a single constant cannot express.
	assert.ok(c.rateAt(14) / c.rateAt(2) > 6);
});

test("integrating the curve matches the measured minutes to sunset", () => {
	const c = learned();
	// Truth from the capture: at 13.824 sunset was 33.2 real minutes away, and
	// at 16.794 it was 13.1. The old uniform math said 19.8 and 9.9.
	const early = nextSunEvent(at(13.824), c).realMinutes;
	const late = nextSunEvent(at(16.794), c).realMinutes;
	assert.ok(Math.abs(early - 33.2) < 2, `early=${early}`);
	assert.ok(Math.abs(late - 13.1) < 2, `late=${late}`);
});

test("the whole night is under 15 minutes, not the 39 a flat rate implies", () => {
	const c = learned();
	// Measured: 19.76 -> 7.45 took 9.7 real minutes.
	const night = c.minutesBetween(19.761, 7.453, fallbackRate(SRV, c));
	assert.ok(night > 6 && night < 15, String(night));
	assert.ok(((24 - (SRV.sunset - SRV.sunrise)) * 80) / 24 > 35); // the old answer
});

test("the cold-start guess knows day from night", () => {
	// dayLengthMinutes is the DAYLIGHT length, so its per-hour average is
	// 80/12.31 = 6.5, not 80/24 = 3.33...
	assert.ok(Math.abs(fallbackRateAt(SRV, 12) - 6.5) < 0.1);
	// ...and the night runs ~8x faster than that.
	assert.ok(Math.abs(fallbackRateAt(SRV, 2) - 10 / 11.692) < 0.02);
	// timeScale is a real multiplier: at 2 the whole clock runs twice as fast.
	assert.ok(Math.abs(fallbackRateAt({ ...SRV, timeScale: 2 }, 12) - 3.25) < 0.05);
	// Nothing usable at all -> Rust's default, never NaN.
	assert.ok(Number.isFinite(fallbackRateAt({}, 12)));
	assert.ok(Number.isFinite(fallbackRate(null, null)));
});

test("a bot that just started still answers roughly right", () => {
	// This is the state right after a deploy: no samples yet. At dawn the whole
	// daylight span is ahead, and the answer has to be ~80 minutes — using one
	// blended (or the instantaneous dawn) rate gave 34.
	const cold = nextSunEvent(at(7.6), new RateCurve());
	assert.equal(cold.kind, "sunset");
	assert.ok(cold.realMinutes > 70 && cold.realMinutes < 85, String(cold.realMinutes));
	assert.equal(cold.learned, 0);
	// And a cold night is minutes, not the ~39 a flat cycle implies.
	const night = nextSunEvent(at(20), new RateCurve());
	assert.ok(night.realMinutes < 15, String(night.realMinutes));
});

test("the curve ignores poll gaps instead of learning garbage from them", () => {
	const c = new RateCurve();
	c.note(10, 0);
	c.note(11, 3600_000); // an hour of real time later: hibernation, not a rate
	assert.equal(c.rateAt(10), null);
	assert.equal(c.lastRate, null);
	c.note(12, 3600_000 + 60_000); // 1 in-game hour in 1 real minute: plausible
	assert.equal(c.rateAt(11), 1);
	// Samples that go backwards or stand still teach nothing.
	const before = c.rateAt(11);
	c.note(12, 3600_000 + 60_000);
	assert.equal(c.rateAt(11), before);
});

test("later observations move a bucket without one sample owning it", () => {
	const c = new RateCurve();
	c.note(10, 0);
	c.note(10.5, 300_000); // 10 min per in-game hour
	assert.equal(c.rateAt(10), 10);
	c.note(10, 600_000);
	c.note(10.5, 720_000); // now 4 min per in-game hour
	assert.equal(c.rateAt(10), 7); // halfway, not a jump to 4
});

test("hoursUntil wraps midnight", () => {
	assert.equal(hoursUntil(10, 19.5), 9.5);
	assert.equal(hoursUntil(23, 7), 8);
	assert.equal(hoursUntil(7, 7), 0);
});

test("daylight is [sunrise, sunset), same as Rust", () => {
	assert.equal(isDaytime(at(12)), true);
	assert.equal(isDaytime(at(SRV.sunrise)), true);
	assert.equal(isDaytime(at(SRV.sunset)), false);
	assert.equal(isDaytime(at(3)), false);
});

test("next event flips at sunset and counts across midnight", () => {
	const c = learned();
	assert.equal(nextSunEvent(at(12), c).kind, "sunset");
	const night = nextSunEvent(at(23), c);
	assert.equal(night.kind, "sunrise");
	assert.equal(night.at, SRV.sunrise);
	assert.equal(night.gameHours.toFixed(3), "8.453");
	// Night hours are cheap in real time — the whole thing is ~10 minutes.
	assert.ok(night.realMinutes < 10, String(night.realMinutes));
});

test("currentRate prefers what was learned at this hour", () => {
	const c = learned();
	assert.equal(currentRate(at(14), c), c.rateAt(14));
	// Unlearned hour falls back rather than returning null/NaN.
	assert.ok(currentRate(at(14), new RateCurve()) > 0);
});

test("formatClock renders the in-game hour, and midnight is 00:00", () => {
	assert.equal(formatClock(0), "00:00");
	assert.equal(formatClock(19.761), "19:46");
	assert.equal(formatClock(23.999), "00:00"); // not 24:00
	assert.equal(formatClock(-1), "23:00");
	assert.equal(formatClock(undefined), "??:??");
});

test("timeLine names the event, when it lands, and how long that really is", () => {
	const c = learned();
	assert.match(timeLine(at(13.824), c), /^13:49 - 3[0-9]min till sunset \(19:46\)$/);
	assert.match(timeLine(at(23), c), /^23:00 - \d+min till sunrise \(07:27\)$/);
});

test("timeLine degrades instead of printing NaN", () => {
	assert.match(timeLine(null), /didn't answer/);
	assert.match(timeLine({}), /didn't answer/);
	assert.equal(timeLine({ time: 12.5 }), "12:30 in game.");
	// An event seconds away never reads as 0min.
	assert.match(timeLine(at(19.7605), learned()), /1min till sunset/);
});
