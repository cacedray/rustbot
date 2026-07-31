const test = require("node:test");
const assert = require("node:assert");
const { Ledger } = require("./ledger.js");

function fakeClock(start = 10_000_000) {
	let t = start;
	const now = () => t;
	now.advance = (ms) => (t += ms);
	return now;
}

test("per-family counters split last-minute vs last-hour", () => {
	const now = fakeClock();
	const ledger = new Ledger({ now });

	ledger.recordUpstream({ family: "roster", path: "/servers/1", status: 200, ms: 40 });
	now.advance(30 * 60 * 1000); // 30 min later
	ledger.recordUpstream({ family: "roster", path: "/servers/1", status: 200, ms: 42 });
	now.advance(30 * 1000); // 30 s later

	const snap = ledger.snapshot();
	assert.equal(snap.counters.roster.upstreamLastMin, 1);
	assert.equal(snap.counters.roster.upstreamLastHour, 2);
	assert.equal(snap.counters.roster.upstreamTotal, 2);
	assert.equal(snap.upstreamLastMin, 1);

	now.advance(61 * 60 * 1000); // everything ages out of the hour window
	const later = ledger.snapshot();
	assert.equal(later.counters.roster.upstreamLastHour, 0);
	assert.equal(later.counters.roster.upstreamTotal, 2); // totals never decay
});

test("ring buffers cap and newest-first ordering", () => {
	const now = fakeClock();
	const ledger = new Ledger({ now, ringSize: 3 });
	for (let i = 1; i <= 5; i++) {
		ledger.recordUpstream({ family: "f", path: `/p${i}`, status: 200, ms: i });
		now.advance(1000);
	}
	const snap = ledger.snapshot();
	assert.equal(snap.recentCalls.length, 3);
	assert.deepEqual(
		snap.recentCalls.map((c) => c.path),
		["/p5", "/p4", "/p3"],
	);
});

test("upstreamByHour is 24 dense buckets, oldest first, current hour last", () => {
	const HOUR = 60 * 60 * 1000;
	const now = fakeClock(100 * HOUR + 5 * 60 * 1000); // 5 min into an hour
	const ledger = new Ledger({ now });

	ledger.recordUpstream({ family: "roster", path: "/a", status: 200, ms: 1 });
	ledger.recordUpstream({ family: "roster", path: "/a", status: 200, ms: 1 });
	now.advance(2 * HOUR);
	ledger.recordUpstream({ family: "roster", path: "/a", status: 200, ms: 1 });

	const bars = ledger.snapshot().upstreamByHour;
	assert.equal(bars.length, 24);
	assert.equal(bars[23], 1); // the in-progress hour
	assert.equal(bars[21], 2); // two hours back
	assert.equal(bars.reduce((a, b) => a + b, 0), 3);

	now.advance(25 * HOUR); // everything ages out of the 24h window
	const later = ledger.snapshot().upstreamByHour;
	assert.equal(later.reduce((a, b) => a + b, 0), 0);
});

test("cache hits, blocked and errors are counted per family", () => {
	const ledger = new Ledger({ now: fakeClock() });
	ledger.recordCacheHit("roster");
	ledger.recordCacheHit("roster");
	ledger.recordBlocked("roster");
	ledger.recordError({ family: "roster", path: "/servers/1", status: 403, kind: "ip-ban", detail: "d" });

	const snap = ledger.snapshot();
	assert.equal(snap.counters.roster.cacheHits, 2);
	assert.equal(snap.counters.roster.blocked, 1);
	assert.equal(snap.counters.roster.errors, 1);
	assert.equal(snap.recentErrors[0].kind, "ip-ban");
});
