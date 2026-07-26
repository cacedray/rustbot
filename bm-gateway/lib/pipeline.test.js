const test = require("node:test");
const assert = require("node:assert");
const { Limiter } = require("./limiter.js");
const { Breaker } = require("./breaker.js");
const { TtlCache } = require("./ttlCache.js");
const { Ledger } = require("./ledger.js");
const { createPipeline, GatewayError } = require("./pipeline.js");

function fakeClock(start = 1000000) {
	let t = start;
	const now = () => t;
	now.advance = (ms) => (t += ms);
	return now;
}

// One clock drives limiter, breaker, cache and ledger so time moves in lockstep.
function makePipeline({ now = fakeClock(), ratePerMin = 60, burst = 10 } = {}) {
	const limiter = new Limiter({ ratePerMin, burst, now });
	const breaker = new Breaker({ now });
	const cache = new TtlCache({ now });
	const ledger = new Ledger({ now });
	// bmClient is only ever handed to `call`, and every test supplies its own
	// call fn — a bare object is enough.
	const pipeline = createPipeline({ bmClient: {}, limiter, breaker, cache, ledger });
	return { now, limiter, breaker, cache, ledger, pipeline };
}

const res404 = (path = "/players/1") => ({
	ok: false,
	status: 404,
	ms: 3,
	path,
	bodyJson: null,
	bodyText: "not found",
	retryAfter: null,
});

const resBan = (path = "/servers/1") => ({
	ok: false,
	status: 403,
	ms: 3,
	path,
	bodyJson: null,
	bodyText: "<html>error code: 1006</html>",
	retryAfter: null,
});

test("breaker trip during the queue wait blocks the dequeued request before upstream", async () => {
	const { now, limiter, pipeline, ledger } = makePipeline({ burst: 1 });

	// Request A takes the burst token and holds its upstream call open...
	let failA;
	const pA = pipeline.request({
		family: "roster",
		cacheKey: "a",
		ttlMs: 1000,
		priority: "background",
		call: () => new Promise((resolve) => (failA = () => resolve(resBan()))),
	});
	await Promise.resolve(); // let A reach its upstream call

	// ...so request B passes the (still closed) gate and queues on the budget.
	let bCalled = false;
	const pB = pipeline.request({
		family: "player",
		cacheKey: "b",
		ttlMs: 1000,
		priority: "background",
		call: async () => {
			bCalled = true;
			return res404();
		},
	});
	await Promise.resolve();

	// A's answer is a Cloudflare 1006 — the breaker trips while B is queued.
	failA();
	await assert.rejects(pA, (err) => err instanceof GatewayError && err.payload.kind === "ip-ban");

	// B gets its token — and must be blocked at the re-check, never upstream.
	now.advance(1000);
	limiter.pump();
	await assert.rejects(
		pB,
		(err) =>
			err instanceof GatewayError &&
			err.status === 503 &&
			err.payload.blocked === true &&
			err.payload.kind === "ip-ban",
	);
	assert.equal(bCalled, false);
	assert.equal(ledger.snapshot().counters.player.blocked, 1);
});

test("upstream 404 is negative-cached: repeat answers 404 as a cache hit, not upstream", async () => {
	const { now, pipeline, ledger } = makePipeline();
	let calls = 0;
	const req = () =>
		pipeline.request({
			family: "player",
			cacheKey: "player:9",
			ttlMs: 30 * 1000,
			priority: "interactive",
			call: async () => {
				calls++;
				return res404("/players/9");
			},
		});

	// Fresh 404: one upstream call, the caller's 404 contract.
	await assert.rejects(req(), (err) => err.status === 404 && err.payload.error === "notfound");
	assert.equal(calls, 1);

	// Repeat inside the negative TTL: same 404, zero upstream, counted as a hit.
	await assert.rejects(req(), (err) => err.status === 404 && err.payload.error === "notfound");
	assert.equal(calls, 1);
	const snap = ledger.snapshot();
	assert.equal(snap.counters.player.upstreamTotal, 1);
	assert.equal(snap.counters.player.cacheHits, 1);

	// The negative TTL is min(family TTL, 60s) = 30s here — after it, upstream again.
	now.advance(30 * 1000);
	await assert.rejects(req(), (err) => err.status === 404);
	assert.equal(calls, 2);
});

test("negative TTL is shorter than a long positive TTL (60s, not the family's)", async () => {
	const { now, pipeline } = makePipeline();
	let calls = 0;
	const req = () =>
		pipeline.request({
			family: "roster",
			cacheKey: "roster:9",
			ttlMs: 115 * 1000,
			priority: "background",
			call: async () => {
				calls++;
				return res404("/servers/9");
			},
		});

	await assert.rejects(req(), (err) => err.status === 404);
	now.advance(59 * 1000);
	await assert.rejects(req(), (err) => err.status === 404);
	assert.equal(calls, 1); // still inside the 60s negative window
	now.advance(1000);
	await assert.rejects(req(), (err) => err.status === 404);
	assert.equal(calls, 2); // 60s < the 115s a positive answer would have lived
});

test("a lone transient 5xx answers 503 without claiming a block; breaker stays closed", async () => {
	const { pipeline, breaker } = makePipeline();
	await assert.rejects(
		pipeline.request({
			family: "server",
			cacheKey: "server:1",
			ttlMs: 1000,
			priority: "interactive",
			call: async () => ({
				ok: false,
				status: 500,
				ms: 3,
				path: "/servers/1",
				bodyJson: null,
				bodyText: "oops",
				retryAfter: null,
			}),
		}),
		(err) =>
			err instanceof GatewayError &&
			err.status === 503 &&
			err.payload.blocked === false &&
			err.payload.error === "upstream" &&
			err.payload.kind === "http",
	);
	assert.equal(breaker.gate(), "closed");
});
