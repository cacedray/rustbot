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
const { buildApp } = require("./server.js");

function makeStack({ disabledReason = null, bmResponder } = {}) {
	const calls = [];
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
		post: async (path, body) => {
			calls.push({ method: "POST", path, body });
			return {
				ok: true,
				status: 200,
				ms: 5,
				path,
				bodyJson: { data: [] },
				bodyText: "",
				retryAfter: null,
			};
		},
	};
	const limiter = new Limiter({ ratePerMin: 6000, burst: 100 });
	const breaker = new Breaker({ disabledReason });
	const cache = new TtlCache();
	const ledger = new Ledger();
	const pipeline = createPipeline({ bmClient, limiter, breaker, cache, ledger });
	const app = buildApp({
		pipeline,
		limiter,
		breaker,
		cache,
		ledger,
		config: { maxRpm: 6000, burst: 100, hasToken: true },
	});
	return { app, calls, breaker };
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

test("player match validates steamId and caches by it", async (t) => {
	const { app, calls } = makeStack();
	const base = await listen(t, app);

	const bad = await fetch(`${base}/v1/players/match`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ steamId: "12345" }),
	});
	assert.equal(bad.status, 400);

	const good = { steamId: "76561198000001001" };
	const r1 = await fetch(`${base}/v1/players/match`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(good),
	});
	assert.equal(r1.status, 200);
	await fetch(`${base}/v1/players/match`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(good),
	});
	assert.equal(calls.length, 1); // second hit served from cache
});

test("param validation rejects junk", async (t) => {
	const { app, calls } = makeStack();
	const base = await listen(t, app);

	assert.equal((await fetch(`${base}/v1/servers/notanid`)).status, 400);
	assert.equal((await fetch(`${base}/v1/servers/search`)).status, 400);
	assert.equal((await fetch(`${base}/v1/players/search`)).status, 400);
	assert.equal((await fetch(`${base}/v1/players/search?q=x&serverId=abc`)).status, 400);
	assert.equal(calls.length, 0);
});

test("search scoping params reach the upstream call", async (t) => {
	const { app, calls } = makeStack();
	const base = await listen(t, app);

	await fetch(`${base}/v1/players/search?q=rosie&serverId=27286944&pageSize=50`);
	assert.equal(calls[0].path, "/players");
	assert.equal(calls[0].params["filter[search]"], "rosie");
	assert.equal(calls[0].params["filter[servers]"], "27286944");
	assert.equal(calls[0].params["page[size]"], 50);

	await fetch(`${base}/v1/servers/search?q=Rusticated%20US%202x`);
	assert.equal(calls[1].path, "/servers");
	assert.equal(calls[1].params["filter[game]"], "rust");
});
