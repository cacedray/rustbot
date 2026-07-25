// In-game clock math (AppTime). Pure — !time renders it and the dashboard
// snapshot ships the computed answers to the web, so the page does no clock
// math of its own.
//
// WHAT THE SERVER ACTUALLY DOES (measured on prod 2026-07-26; both bots'
// servers report dayLengthMinutes 80, timeScale 1):
//   daylight  07:28 -> 19:46  (12.31 in-game h)  takes ~80 real minutes
//   night     19:46 -> 07:28  (11.69 in-game h)  takes ~9.7 real minutes
// So `dayLengthMinutes` is the DAYLIGHT stretch, not the 24-hour cycle, and the
// clock's speed swings roughly 10x across a day: ~6.6 real minutes per in-game
// hour around midday, ~0.67 through the night, with fast transitions at dusk
// and dawn. Nothing in AppTime describes that shape — timeScale stays 1 (it's
// the server's manual time multiplier, not the day/night curve).
//
// So the bot LEARNS the shape. Every getTime this process makes feeds
// RateCurve, and predictions integrate the learned curve instead of assuming a
// constant rate. Validated cross-server before it was written: a curve learned
// from one server predicted the OTHER server's minutes-to-sunset within ~1
// minute across the whole afternoon, where the old uniform math ran 40% under.
//
// What this replaced: !time hardcoded "24 in-game hours = 60 real minutes" (45
// at night) and the dashboard used dayLengthMinutes/24 — both a uniform cycle,
// which is the one thing Rust's clock is not.

const BUCKETS = 48; // half an in-game hour each
const BUCKET_HOURS = 24 / BUCKETS;
// A pair of samples further apart than this describes a POLL GAP (hibernation,
// a reconnect, a watcher closing the page), not the rate of the clock.
const MAX_GAME_GAP = 6; // in-game hours
const MAX_REAL_GAP = 10; // real minutes
// Weight of a fresh observation against what the bucket already held. Half
// keeps the curve current without letting one jittery sample own a bucket.
const EMA_WEIGHT = 0.5;

function num(v, dflt) {
	const n = Number(v);
	return Number.isFinite(n) ? n : dflt;
}

function wrapHour(h) {
	return ((h % 24) + 24) % 24;
}

// Forward distance in in-game hours, wrapping midnight (23:00 -> 07:00 = 8).
function hoursUntil(from, target) {
	return wrapHour(num(target, 0) - num(from, 0));
}

// Walk `span` in-game hours forward from `from`, calling
// fn(bucketIndex, hours, hourAtStart) for each bucket the span touches.
function walkSpan(from, span, fn) {
	let h = wrapHour(from);
	let left = span;
	let guard = 0;
	while (left > 1e-9 && guard++ <= BUCKETS * 2 + 2) {
		const i = Math.floor(h / BUCKET_HOURS) % BUCKETS;
		const toEdge = (i + 1) * BUCKET_HOURS - h;
		const step = Math.min(left, toEdge > 1e-9 ? toEdge : BUCKET_HOURS);
		fn(i, step, h);
		left -= step;
		h = wrapHour(h + step);
	}
}

// Real minutes per in-game hour, per half-hour of the in-game day, learned from
// consecutive getTime observations. In-memory and per bot: one full cycle
// (~90 real minutes here) fills it, and it self-corrects if the server's
// settings change.
class RateCurve {
	constructor() {
		this.buckets = new Array(BUCKETS).fill(null);
		this.last = null; // { hour, atMs }
		this.lastRate = null; // most recent instantaneous rate
	}

	// One AppTime observation. Feed EVERY getTime the process makes — the
	// samples are free, they're calls the bot already had a reason to spend.
	note(hour, atMs) {
		const h = Number(hour);
		const t = Number(atMs);
		if (!Number.isFinite(h) || !Number.isFinite(t)) return;
		const prev = this.last;
		this.last = { hour: wrapHour(h), atMs: t };
		if (!prev) return;
		const dGame = wrapHour(h - prev.hour);
		const dReal = (t - prev.atMs) / 60000;
		if (!(dGame > 0) || dGame > MAX_GAME_GAP) return;
		if (!(dReal > 0) || dReal > MAX_REAL_GAP) return;
		const rate = dReal / dGame;
		this.lastRate = rate;
		walkSpan(prev.hour, dGame, (i) => {
			this.buckets[i] =
				this.buckets[i] === null
					? rate
					: this.buckets[i] * (1 - EMA_WEIGHT) + rate * EMA_WEIGHT;
		});
	}

	// Learned rate at an in-game hour, or null where nothing has been seen yet.
	rateAt(hour) {
		return this.buckets[Math.floor(wrapHour(hour) / BUCKET_HOURS) % BUCKETS];
	}

	// Integrate: real minutes to get from one in-game hour to another. Stretches
	// the curve hasn't learned yet fall back PER BUCKET — day and night run at
	// wildly different speeds, so one constant across the span would be wrong at
	// one end or the other (see fallbackRateAt).
	minutesBetween(from, to, fallbackAt) {
		const rateFor =
			typeof fallbackAt === "function" ? fallbackAt : () => fallbackAt;
		let total = 0;
		walkSpan(from, hoursUntil(from, to), (i, hours, hour) => {
			const r = this.buckets[i] === null ? rateFor(hour) : this.buckets[i];
			total += hours * r;
		});
		return total;
	}

	// How much of a span the curve actually knows (0..1) — the estimate is a
	// guess where this is low.
	learnedFraction(from, to) {
		const span = hoursUntil(from, to);
		if (span <= 0) return 1;
		let known = 0;
		walkSpan(from, span, (i, hours) => {
			if (this.buckets[i] !== null) known += hours;
		});
		return known / span;
	}
}

// Rust's own convention: daylight is [sunrise, sunset).
function isDaytime(t) {
	const time = num(t && t.time, NaN);
	return time >= num(t && t.sunrise, NaN) && time < num(t && t.sunset, NaN);
}

// AppTime says how long DAYLIGHT lasts but nothing about the night, so a cold
// curve needs a number for it. Measured 9.7 real minutes on both prod servers
// (dayLengthMinutes 80). Only used until the curve has actually watched a
// night, which takes one cycle.
const DEFAULT_NIGHT_MINUTES = 10;

// Best guess for an in-game hour the curve hasn't learned yet. Day and night
// differ by ~10x, so the guess has to know which one it lands in — assuming one
// rate for a whole span made a cold bot answer "34min till sunset" at dawn
// (the dawn rate applied to the entire day) where the truth was ~80.
// dayLengthMinutes is the DAYLIGHT length, so its per-hour average is the right
// daytime default; timeScale is the server's manual multiplier (at 2 the whole
// clock runs twice as fast).
function fallbackRateAt(t, hour) {
	const scale = num(t && t.timeScale, 1) > 0 ? num(t.timeScale, 1) : 1;
	const sunrise = num(t && t.sunrise, NaN);
	const sunset = num(t && t.sunset, NaN);
	const dayLen = num(t && t.dayLengthMinutes, 60);
	if (!Number.isFinite(sunrise) || !Number.isFinite(sunset)) {
		return dayLen / 24 / scale; // no sun data at all: the old flat reading
	}
	const daySpan = hoursUntil(sunrise, sunset);
	const nightSpan = 24 - daySpan;
	const inDay = daySpan <= 0 || hoursUntil(sunrise, wrapHour(num(hour, sunrise))) < daySpan;
	if (inDay) return (daySpan > 0 ? dayLen / daySpan : dayLen / 24) / scale;
	return (nightSpan > 0 ? DEFAULT_NIGHT_MINUTES / nightSpan : dayLen / 24) / scale;
}

// The single rate to assume for a whole span when nothing better exists.
function fallbackRate(t, curve) {
	if (curve && curve.lastRate > 0) return curve.lastRate;
	return fallbackRateAt(t, t && t.time);
}

// Real minutes per in-game hour right now — what the web needs to run the clock
// between snapshot refreshes. Here the latest observation IS the best answer:
// it describes exactly the stretch being extrapolated.
function currentRate(t, curve) {
	const learned = curve && curve.rateAt(num(t && t.time, 0));
	if (learned) return learned;
	if (curve && curve.lastRate > 0) return curve.lastRate;
	return fallbackRateAt(t, t && t.time);
}

// What's next and how far off, in both clocks.
function nextSunEvent(t, curve) {
	const day = isDaytime(t);
	const at = day ? num(t.sunset, 0) : num(t.sunrise, 0);
	const gameHours = hoursUntil(t.time, at);
	// Per-hour fallback: a span the curve hasn't seen is priced by whether each
	// piece of it is day or night, not by one blended rate.
	const fb = (hour) => fallbackRateAt(t, hour);
	return {
		kind: day ? "sunset" : "sunrise",
		at,
		gameHours,
		realMinutes: curve
			? curve.minutesBetween(num(t.time, 0), at, fb)
			: new RateCurve().minutesBetween(num(t.time, 0), at, fb),
		learned: curve ? curve.learnedFraction(num(t.time, 0), at) : 0,
	};
}

// 0..24 float -> "HH:MM". 23.999 rounds to midnight, which is 00:00, not 24:00.
function formatClock(hour) {
	const n = Number(hour);
	if (!Number.isFinite(n)) return "??:??";
	let total = Math.round(wrapHour(n) * 60);
	if (total >= 1440) total = 0;
	return (
		String(Math.floor(total / 60)).padStart(2, "0") +
		":" +
		String(total % 60).padStart(2, "0")
	);
}

// The !time line: "13:07 - 33min till sunset (19:46)".
function timeLine(t, curve) {
	if (!t || !Number.isFinite(Number(t.time))) {
		return "Server didn't answer with the time.";
	}
	const clock = formatClock(t.time);
	if (!Number.isFinite(Number(t.sunrise)) || !Number.isFinite(Number(t.sunset))) {
		return clock + " in game.";
	}
	const next = nextSunEvent(t, curve);
	return (
		clock +
		" - " +
		Math.max(1, Math.round(next.realMinutes)) +
		"min till " +
		next.kind +
		" (" +
		formatClock(next.at) +
		")"
	);
}

module.exports = {
	RateCurve,
	BUCKETS,
	DEFAULT_NIGHT_MINUTES,
	hoursUntil,
	isDaytime,
	fallbackRate,
	fallbackRateAt,
	currentRate,
	nextSunEvent,
	formatClock,
	timeLine,
};
