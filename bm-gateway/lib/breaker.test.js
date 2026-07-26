const test = require("node:test");
const assert = require("node:assert");
const {
	Breaker,
	classifyUpstream,
	TRANSIENT_TRIP_COUNT,
	TRANSIENT_WINDOW_MS,
} = require("./breaker.js");

function fakeClock(start = 1000000) {
	let t = start;
	const now = () => t;
	now.advance = (ms) => (t += ms);
	return now;
}

test("classifyUpstream matches the semantics learned from the 2026-06 ban", () => {
	assert.equal(
		classifyUpstream({ status: 403, bodyText: "cloudflare... error code: 1006" }).kind,
		"ip-ban",
	);
	assert.equal(classifyUpstream({ status: 403, bodyText: "forbidden" }).kind, "auth");
	assert.equal(classifyUpstream({ status: 401, bodyText: "" }).kind, "auth");
	assert.equal(classifyUpstream({ status: 404 }).backoffMs, 0);
	assert.equal(classifyUpstream({ status: 500 }).kind, "http");
	assert.equal(classifyUpstream({ netError: true, message: "x" }).kind, "net");

	const rate = classifyUpstream({ status: 429, retryAfter: "7" });
	assert.equal(rate.kind, "rate");
	assert.equal(rate.backoffMs, 7000);
	const rateNoHeader = classifyUpstream({ status: 429 });
	assert.equal(rateNoHeader.backoffMs, 5 * 60 * 1000);

	assert.equal(classifyUpstream({ status: 403, bodyText: "error code: 1006" }).backoffMs, 30 * 60 * 1000);
});

test("open -> half-open single probe -> close on success", () => {
	const now = fakeClock();
	const breaker = new Breaker({ now });
	assert.equal(breaker.gate(), "closed");

	breaker.onFailure(classifyUpstream({ status: 403, bodyText: "error code: 1006" }));
	assert.equal(breaker.gate(), "open");
	assert.equal(breaker.blockedInfo().kind, "ip-ban");

	now.advance(30 * 60 * 1000 + 1);
	assert.equal(breaker.gate(), "probe"); // exactly one probe slot
	assert.equal(breaker.gate(), "open"); // concurrent callers stay blocked

	breaker.onSuccess();
	assert.equal(breaker.gate(), "closed");
	assert.equal(breaker.blockedInfo().blocked, false);
});

test("failed probe re-opens with a fresh window", () => {
	const now = fakeClock();
	const breaker = new Breaker({ now });
	breaker.onFailure(classifyUpstream({ status: 429, retryAfter: "60" }));
	now.advance(60 * 1000 + 1);
	assert.equal(breaker.gate(), "probe");
	breaker.onFailure(classifyUpstream({ status: 429, retryAfter: "60" }));
	assert.equal(breaker.gate(), "open");
	assert.equal(breaker.trips, 2);
});

test("transient failures (http/net) trip only on the Nth inside the window", () => {
	const now = fakeClock();
	const breaker = new Breaker({ now });

	// One routine 5xx (or dropped socket) is NOT an outage — stay closed.
	breaker.onFailure(classifyUpstream({ status: 500 }));
	assert.equal(breaker.gate(), "closed");
	breaker.onFailure(classifyUpstream({ netError: true, message: "socket hang up" }));
	assert.equal(breaker.gate(), "closed");
	assert.equal(breaker.trips, 0);

	// The Nth failure inside the window is a pattern — open.
	for (let i = breaker.transientFailures.length; i < TRANSIENT_TRIP_COUNT; i++) {
		breaker.onFailure(classifyUpstream({ status: 502 }));
	}
	assert.equal(breaker.gate(), "open");
	assert.equal(breaker.blockedInfo().kind, "http");
	assert.equal(breaker.trips, 1);
});

test("transient window slides: stale failures age out, a success resets the streak", () => {
	const now = fakeClock();
	const breaker = new Breaker({ now });

	// Two failures, then the window passes — they no longer count.
	breaker.onFailure(classifyUpstream({ status: 500 }));
	breaker.onFailure(classifyUpstream({ status: 500 }));
	now.advance(TRANSIENT_WINDOW_MS + 1);
	breaker.onFailure(classifyUpstream({ status: 500 }));
	assert.equal(breaker.gate(), "closed");

	// Two more (now 3 pushes since the window, but the first aged out)...
	breaker.onFailure(classifyUpstream({ status: 500 }));
	// ...and a success wipes the streak entirely.
	breaker.onSuccess();
	breaker.onFailure(classifyUpstream({ status: 500 }));
	breaker.onFailure(classifyUpstream({ status: 500 }));
	assert.equal(breaker.gate(), "closed");
	assert.equal(breaker.trips, 0);
});

test("ban-class kinds still trip on a single failure", () => {
	for (const classified of [
		classifyUpstream({ status: 403, bodyText: "error code: 1006" }), // ip-ban
		classifyUpstream({ status: 401 }), // auth
		classifyUpstream({ status: 429, retryAfter: "60" }), // rate
	]) {
		const breaker = new Breaker({ now: fakeClock() });
		breaker.onFailure(classified);
		assert.equal(breaker.gate(), "open", `${classified.kind} must single-trip`);
		assert.equal(breaker.trips, 1);
	}
});

test("a transient failure during half-open re-opens immediately (no fresh count)", () => {
	const now = fakeClock();
	const breaker = new Breaker({ now });
	for (let i = 0; i < TRANSIENT_TRIP_COUNT; i++) {
		breaker.onFailure(classifyUpstream({ status: 500 }));
	}
	assert.equal(breaker.gate(), "open");

	now.advance(5 * 60 * 1000 + 1); // http backoff expired
	assert.equal(breaker.gate(), "probe");
	breaker.onFailure(classifyUpstream({ status: 500 })); // failed probe
	assert.equal(breaker.gate(), "open"); // one failure was enough — outage still on
});

test("openNow: hard-open only, never claims or blocks the probe slot", () => {
	const now = fakeClock();
	const breaker = new Breaker({ now });
	assert.equal(breaker.openNow(), false);

	breaker.onFailure(classifyUpstream({ status: 403, bodyText: "error code: 1006" }));
	assert.equal(breaker.openNow(), true);

	now.advance(30 * 60 * 1000 + 1); // backoff expired: half-open
	assert.equal(breaker.openNow(), false); // not hard-open...
	assert.equal(breaker.gate(), "probe"); // ...so the probe slot is still claimable
	assert.equal(breaker.openNow(), false); // and re-checking doesn't block the probe

	const disabled = new Breaker({ now, disabledReason: "disabled" });
	assert.equal(disabled.openNow(), true);
});

test("a 404 never opens the breaker", () => {
	const now = fakeClock();
	const breaker = new Breaker({ now });
	breaker.onFailure(classifyUpstream({ status: 404 }));
	assert.equal(breaker.gate(), "closed");
});

test("disabledReason keeps the breaker permanently open", () => {
	const now = fakeClock();
	const breaker = new Breaker({ now, disabledReason: "disabled" });
	assert.equal(breaker.gate(), "open");
	now.advance(365 * 24 * 60 * 60 * 1000);
	assert.equal(breaker.gate(), "open");
	assert.equal(breaker.blockedInfo().kind, "disabled");

	const noToken = new Breaker({ now, disabledReason: "no-token" });
	assert.equal(noToken.blockedInfo().kind, "no-token");
});
