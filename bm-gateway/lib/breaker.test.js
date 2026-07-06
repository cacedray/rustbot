const test = require("node:test");
const assert = require("node:assert");
const { Breaker, classifyUpstream } = require("./breaker.js");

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
