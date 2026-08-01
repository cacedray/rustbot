// End-to-end over the express app with a stubbed BM upstream: proves the
// wiring (routes -> pipeline -> cache/breaker/limiter/ledger) without touching
// the network.

const test = require("node:test");
const assert = require("node:assert");
const { Limiter } = require("./lib/limiter.js");
const { Breaker } = require("./lib/breaker.js");
const { TtlCache } = require("./lib/ttlCache.js");
const { Ledger } = require("./lib/ledger.js");
const { createPipeline } = require("./lib/pipeline.js");
const { CallerQuota } = require("./lib/callerQuota.js");
const { buildApp } = require("./server.js");

function makeStack({ disabledReason = null, bmResponder, callerRpm = 0, gatewayKey = null } = {}) {
	const calls = [];
	// GET-only: the sole POST route (/v1/players/match) was removed as an
	// unused budget drain.
	const bmClient = {
		get: async (path, params) => {
			calls.push({ method: "GET", path, params });
			return bmResponder
				? bmResponder(path, params)
				: {
						ok: true,
						status: 200,
						ms: 5,
						path,
						bodyJson: { data: { id: "42" }, included: [] },
						bodyText: "",
						retryAfter: null,
					};
		},
	};
	const limiter = new Limiter({ ratePerMin: 6000, burst: 100 });
	const breaker = new Breaker({ disabledReason });
	const cache = new TtlCache();
	const ledger = new Ledger();
	const callerQuota = callerRpm
		? new CallerQuota({ ratePerMin: callerRpm, burst: callerRpm })
		: null;
	const pipeline = createPipeline({ bmClient, limiter, breaker, cache, ledger, callerQuota });
	const app = buildApp({
		pipeline,
		limiter,
		breaker,
		cache,
		ledger,
		callerQuota,
		gatewayKey,
		config: { maxRpm: 6000, burst: 100, hasToken: true },
	});
	return { app, calls, breaker, callerQuota };
}

function listen(t, app) {
	return new Promise((resolve) => {
		const srv = app.listen(0, "127.0.0.1", () => {
			t.after(() => srv.close());
			resolve(`http://127.0.0.1:${srv.address().port}`);
		});
	});
}

test("roster requests collapse: two callers, one upstream call", async (t) => {
	const { app, calls } = makeStack();
	const base = await listen(t, app);

	const r1 = await fetch(`${base}/v1/servers/42/roster`);
	const r2 = await fetch(`${base}/v1/servers/42/roster`);
	assert.equal(r1.status, 200);
	assert.equal(r2.status, 200);
	assert.deepEqual(await r1.json(), { data: { id: "42" }, included: [] });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].params.include, "player");

	const stats = await (await fetch(`${base}/stats`)).json();
	assert.equal(stats.counters.roster.upstreamTotal, 1);
	assert.equal(stats.counters.roster.cacheHits, 1);
});

test("disabled gateway answers blocked with zero upstream calls", async (t) => {
	const { app, calls } = makeStack({ disabledReason: "disabled" });
	const base = await listen(t, app);

	const res = await fetch(`${base}/v1/servers/42/roster`);
	assert.equal(res.status, 503);
	const body = await res.json();
	assert.equal(body.blocked, true);
	assert.equal(body.kind, "disabled");
	assert.equal(calls.length, 0);
});

test("upstream 404 passes through and does NOT open the breaker", async (t) => {
	const { app, calls, breaker } = makeStack({
		bmResponder: (path) => ({
			ok: false,
			status: 404,
			ms: 3,
			path,
			bodyJson: null,
			bodyText: "not found",
			retryAfter: null,
		}),
	});
	const base = await listen(t, app);

	const res = await fetch(`${base}/v1/players/123`);
	assert.equal(res.status, 404);
	assert.deepEqual(await res.json(), { error: "notfound" });
	assert.equal(breaker.gate(), "closed");

	// A different player id goes upstream again (no global blocking from a 404).
	await fetch(`${base}/v1/players/124`);
	assert.equal(calls.length, 2);
});

test("Cloudflare 1006 opens the breaker globally; next call is blocked without upstream", async (t) => {
	const { app, calls } = makeStack({
		bmResponder: (path) => ({
			ok: false,
			status: 403,
			ms: 3,
			path,
			bodyJson: null,
			bodyText: "<html>error code: 1006</html>",
			retryAfter: null,
		}),
	});
	const base = await listen(t, app);

	const first = await fetch(`${base}/v1/servers/42/roster`);
	assert.equal(first.status, 503);
	const firstBody = await first.json();
	assert.equal(firstBody.blocked, true);
	assert.equal(firstBody.kind, "ip-ban");
	assert.ok(firstBody.until > Date.now());
	assert.equal(calls.length, 1);

	// Different resource, same breaker: no new upstream call.
	const second = await fetch(`${base}/v1/players/99`);
	assert.equal(second.status, 503);
	assert.equal((await second.json()).kind, "ip-ban");
	assert.equal(calls.length, 1);

	const stats = await (await fetch(`${base}/stats`)).json();
	assert.equal(stats.breaker.kind, "ip-ban");
	assert.equal(stats.counters.player.blocked, 1);
});

test("repeat 404 for the same id is served from the negative cache", async (t) => {
	const { app, calls } = makeStack({
		bmResponder: (path) => ({
			ok: false,
			status: 404,
			ms: 3,
			path,
			bodyJson: null,
			bodyText: "not found",
			retryAfter: null,
		}),
	});
	const base = await listen(t, app);

	// Garbage id hammered twice: same 404 both times, ONE upstream call.
	const r1 = await fetch(`${base}/v1/players/123`);
	assert.equal(r1.status, 404);
	assert.deepEqual(await r1.json(), { error: "notfound" });
	const r2 = await fetch(`${base}/v1/players/123`);
	assert.equal(r2.status, 404);
	assert.deepEqual(await r2.json(), { error: "notfound" });
	assert.equal(calls.length, 1);

	const stats = await (await fetch(`${base}/stats`)).json();
	assert.equal(stats.counters.player.upstreamTotal, 1);
	assert.equal(stats.counters.player.cacheHits, 1);
});

test("a single 5xx answers 503 without tripping the global breaker", async (t) => {
	let failNext = true;
	const { app, calls, breaker } = makeStack({
		bmResponder: (path) => {
			if (failNext) {
				failNext = false;
				return { ok: false, status: 500, ms: 3, path, bodyJson: null, bodyText: "oops", retryAfter: null };
			}
			return { ok: true, status: 200, ms: 3, path, bodyJson: { data: [] }, bodyText: "", retryAfter: null };
		},
	});
	const base = await listen(t, app);

	const first = await fetch(`${base}/v1/servers/42`);
	assert.equal(first.status, 503);
	const body = await first.json();
	assert.equal(body.blocked, false);
	assert.equal(body.error, "upstream");
	assert.equal(body.kind, "http");
	assert.equal(breaker.gate(), "closed");

	// The next request still goes upstream — no minutes-long global blank.
	const second = await fetch(`${base}/v1/servers/43`);
	assert.equal(second.status, 200);
	assert.equal(calls.length, 2);
});

test("param validation rejects junk", async (t) => {
	const { app, calls } = makeStack();
	const base = await listen(t, app);

	assert.equal((await fetch(`${base}/v1/servers/notanid`)).status, 400);
	assert.equal((await fetch(`${base}/v1/servers/search`)).status, 400);
	assert.equal(calls.length, 0);
});

test("removed player search/match endpoints stay gone (unused budget drains)", async (t) => {
	const { app, calls } = makeStack();
	const base = await listen(t, app);

	// "search" now falls into /v1/players/:id validation; match has no route.
	assert.equal((await fetch(`${base}/v1/players/search?q=rosie`)).status, 400);
	const match = await fetch(`${base}/v1/players/match`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ steamId: "76561198000001001" }),
	});
	assert.equal(match.status, 404);
	assert.equal(calls.length, 0); // neither ever reaches upstream
});

test("search scoping params reach the upstream call", async (t) => {
	const { app, calls } = makeStack();
	const base = await listen(t, app);

	await fetch(`${base}/v1/servers/search?q=Rusticated%20US%202x&pageSize=10`);
	assert.equal(calls[0].path, "/servers");
	assert.equal(calls[0].params["filter[search]"], "Rusticated US 2x");
	assert.equal(calls[0].params["filter[game]"], "rust");
	assert.equal(calls[0].params["page[size]"], 10);
});

// One bot spending the shared budget on player lookups with ever-new ids used
// to stall every other bot's roster poll until it timed out. The limiter is
// fair between request kinds and blind to which tenant is asking.
test("a flooding caller is cut off before it can starve the others", async (t) => {
	const { app, calls } = makeStack({ callerRpm: 3 });
	const base = await listen(t, app);

	const flood = [];
	for (let i = 0; i < 10; i++) {
		flood.push(
			await fetch(`${base}/v1/players/${1000 + i}`, { headers: { "x-caller-id": "greedy" } }),
		);
	}

	assert.equal(flood.filter((r) => r.ok).length, 3);
	assert.equal(flood.filter((r) => r.status === 429).length, 7);
	assert.equal(calls.length, 3, "refused requests never reach BattleMetrics");

	const bystander = await fetch(`${base}/v1/servers/99/roster`, {
		headers: { "x-caller-id": "quiet" },
	});
	assert.equal(bystander.ok, true);
});

test("a cache hit costs the caller nothing", async (t) => {
	const { app, calls } = makeStack({ callerRpm: 2 });
	const base = await listen(t, app);
	const headers = { "x-caller-id": "bot-a" };

	for (let i = 0; i < 10; i++) {
		const res = await fetch(`${base}/v1/servers/7/roster`, { headers });
		assert.equal(res.ok, true, `request ${i} should be served from cache`);
	}

	assert.equal(calls.length, 1);
});

// A 404 is a fact about an id, not a snapshot of a player: remembering it for
// only the 30s positive TTL meant a caller feeding garbage ids paid upstream
// budget over and over for the same non-answer.
test("no such player is remembered well past the positive TTL", async (t) => {
	const { app, calls } = makeStack({
		bmResponder: () => ({ ok: false, status: 404, ms: 3, path: "/players/1", bodyText: "", retryAfter: null }),
	});
	const base = await listen(t, app);

	const first = await fetch(`${base}/v1/players/1`);
	assert.equal(first.status, 404);
	for (let i = 0; i < 5; i++) {
		assert.equal((await fetch(`${base}/v1/players/1`)).status, 404);
	}

	assert.equal(calls.length, 1);
});

// The relay key is a secret shared with OUR relay and means nothing to
// BattleMetrics. It used to be sent whenever it happened to be set, so a .env
// that went direct but forgot to clear it handed the secret to Cloudflare.
test("the relay key is only sent to the relay", async () => {
	const { createBmClient } = require("./lib/bmClient.js");
	const seen = [];
	const fetchImpl = async (url, opts) => {
		seen.push(opts.headers);
		return { ok: true, status: 200, headers: new Map(), text: async () => "{}" };
	};

	await createBmClient({
		token: "t", relayKey: "shhh", fetchImpl,
		baseUrl: "https://api.battlemetrics.com",
	}).get("/servers/1");
	await createBmClient({
		token: "t", relayKey: "shhh", fetchImpl,
		baseUrl: "https://bm-relay.example.vercel.app",
	}).get("/servers/1");

	assert.equal(seen[0]["x-relay-key"], undefined);
	assert.equal(seen[1]["x-relay-key"], "shhh");
});

// The gateway holds the BM token and a fleet-wide budget and served its whole
// ledger to anything that could reach the port.
test("without the key, only /health answers", async (t) => {
	const { app } = makeStack({ gatewayKey: "test-gateway-key-long" });
	const base = await listen(t, app);

	assert.equal((await fetch(`${base}/health`)).status, 200);
	assert.equal((await fetch(`${base}/stats`)).status, 401);
	assert.equal((await fetch(`${base}/v1/servers/1/roster`)).status, 401);
	assert.equal(
		(await fetch(`${base}/stats`, { headers: { "x-gateway-key": "wrong-key-same-length" } })).status,
		401,
	);
});

test("with the key, everything answers as before", async (t) => {
	const { app } = makeStack({ gatewayKey: "test-gateway-key-long" });
	const base = await listen(t, app);
	const headers = { "x-gateway-key": "test-gateway-key-long" };

	assert.equal((await fetch(`${base}/stats`, { headers })).status, 200);
	assert.equal((await fetch(`${base}/v1/servers/1/roster`, { headers })).status, 200);
});
