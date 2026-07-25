// In-game clock math (AppTime). Pure — !time renders it, the dashboard
// snapshot ships the same fields to the web, which mirrors this file in
// web/src/utils/mapMath.ts (keep the two in step).
//
// THE BUG THIS EXISTS TO FIX: the clock does NOT advance at
// dayLengthMinutes/24 real minutes per in-game hour. Rust warps time with
// `timeScale` so the daylight stretch takes far longer in real time than the
// night, and AppTime reports the current multiplier on every getTime — we were
// dropping the field and assuming a uniform cycle. Measured on prod
// (2026-07-26), both servers report dayLengthMinutes 80 with timeScale ~0.5
// through the day: 24 in-game hours would nominally be 80 real minutes, but
// sunrise->sunset (12.3h) alone actually takes ~82. !time was worse still — it
// ignored dayLengthMinutes too and hardcoded 60 (day) / 45 (night), so
// "minutes till sunset" came out ~2.7x short.
//
// Note the limit of this model: timeScale is an INSTANTANEOUS rate. Predicting
// across a sunrise/sunset boundary (where the scale changes) would need Rust's
// curve, which AppTime doesn't expose — but both answers here (till sunset
// while it's day, till sunrise while it's night) stay inside the current
// stretch, so the current rate is the right one to use.

// Real minutes per in-game hour, right now. Falls back to the uniform cycle
// when a payload predates the timeScale capture, and to Rust's 60-minute
// default when even dayLengthMinutes is missing.
function realMinutesPerGameHour(t) {
	const dayLen = Number(t && t.dayLengthMinutes) > 0 ? Number(t.dayLengthMinutes) : 60;
	const scale = Number(t && t.timeScale) > 0 ? Number(t.timeScale) : 1;
	return dayLen / 24 / scale;
}

// Forward distance in in-game hours, wrapping midnight (23:00 -> 07:00 = 8).
function hoursUntil(from, target) {
	return (((Number(target) - Number(from)) % 24) + 24) % 24;
}

// Rust's own convention: daylight is [sunrise, sunset).
function isDaytime(t) {
	const time = Number(t.time);
	return time >= Number(t.sunrise) && time < Number(t.sunset);
}

// What's next and how far off, in BOTH clocks.
//   { kind: "sunset"|"sunrise", at, gameHours, realMinutes }
function nextSunEvent(t) {
	const day = isDaytime(t);
	const at = day ? Number(t.sunset) : Number(t.sunrise);
	const gameHours = hoursUntil(t.time, at);
	return {
		kind: day ? "sunset" : "sunrise",
		at,
		gameHours,
		realMinutes: gameHours * realMinutesPerGameHour(t),
	};
}

// 0..24 float -> "HH:MM". 23.999 rounds to 24:00, which is midnight, not hour 24.
function formatClock(hour) {
	const n = Number(hour);
	if (!Number.isFinite(n)) return "??:??";
	let total = Math.round(((n % 24) + 24) % 24 * 60);
	if (total >= 1440) total = 0;
	const h = Math.floor(total / 60);
	const m = total % 60;
	return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
}

// Whole minutes, never "0min" for something that hasn't happened yet.
function roundMinutes(mins) {
	return Math.max(1, Math.round(mins));
}

// The !time line: "13:07 - 45min till sunset (19:46)".
function timeLine(t) {
	if (!t || !Number.isFinite(Number(t.time))) return "Server didn't answer with the time.";
	const clock = formatClock(t.time);
	if (!Number.isFinite(Number(t.sunrise)) || !Number.isFinite(Number(t.sunset))) {
		return clock + " in game.";
	}
	const next = nextSunEvent(t);
	return (
		clock +
		" - " +
		roundMinutes(next.realMinutes) +
		"min till " +
		next.kind +
		" (" +
		formatClock(next.at) +
		")"
	);
}

module.exports = {
	realMinutesPerGameHour,
	hoursUntil,
	isDaytime,
	nextSunEvent,
	formatClock,
	timeLine,
};
