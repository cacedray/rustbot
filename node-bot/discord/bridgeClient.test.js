const test = require("node:test");
const assert = require("node:assert");
const BridgeClient = require("./bridgeClient.js");

// The property discord.js used to give for free, now guarded explicitly: sends
// to ONE channel must arrive in the order they were made. In-process, the
// library's per-route rate-limit bucket serialised them; over HTTP nothing does,
// and mirrored team chat arriving shuffled is the kind of bug nobody reports.

function fakeFetch(record, delaysByText = {}) {
	return async (url, opts) => {
		const body = JSON.parse(opts.body);
		const delay = delaysByText[body.text] ?? 0;
		if (delay) await new Promise((r) => setTimeout(r, delay));
		record.push(body.text);
		return { ok: true, status: 202 };
	};
}

const client = () => new BridgeClient("http://bridge:2277", "k".repeat(16));

test("same channel: sends arrive in order even when the first is slowest", async () => {
	const seen = [];
	global.fetch = fakeFetch(seen, { a: 40, b: 20, c: 0 });
	const c = client();
	// Fired together, deliberately fastest-last. Without the chain the order
	// would come out c, b, a.
	await Promise.all([
		c.sendMessageToBoundChannel("chan", "a"),
		c.sendMessageToBoundChannel("chan", "b"),
		c.sendMessageToBoundChannel("chan", "c"),
	]);
	assert.deepStrictEqual(seen, ["a", "b", "c"]);
});

test("different channels do not block each other", async () => {
	const seen = [];
	global.fetch = fakeFetch(seen, { slow: 40 });
	const c = client();
	await Promise.all([
		c.sendMessageToBoundChannel("slowchan", "slow"),
		c.sendMessageToBoundChannel("fastchan", "fast"),
	]);
	// One channel being backed up must not delay another team's chat.
	assert.deepStrictEqual(seen, ["fast", "slow"]);
});

test("a dead bridge cannot grow the queue without bound", async () => {
	const seen = [];
	global.fetch = async () => {
		await new Promise((r) => setTimeout(r, 5));
		throw new Error("bridge down");
	};
	const c = client();
	const sends = [];
	for (let i = 0; i < 80; i++) sends.push(c.sendMessageToBoundChannel("chan", `m${i}`));
	const results = await Promise.all(sends);
	// Past the cap it drops rather than queues, and never rejects.
	assert.ok(results.filter((r) => r === false).length >= 30, "over-cap sends should be dropped");
	assert.strictEqual(seen.length, 0);
});

test("a failing send never rejects", async () => {
	global.fetch = async () => { throw new Error("boom"); };
	const c = client();
	// unhandledRejection is fatal in this process; Discord delivery has always
	// been best effort, so a failure must resolve false rather than throw.
	assert.strictEqual(await c.sendMessageToBoundChannel("chan", "x"), false);
});

test("disabled with no bridge url: sends and probes both no-op", async () => {
	const off = new BridgeClient("", "k".repeat(16));
	assert.deepStrictEqual(off.status(), { enabled: false, ready: false });
	assert.strictEqual(await off.sendMessageToBoundChannel("chan", "x"), false);
	assert.strictEqual(await off.probe(), false);
});

// Readiness is what the bridge's /healthz says about the Discord session — a
// quiet stack that never sends anything must still read as connected. Learned
// on prod 2026-08-01: send-derived readiness reported a working bot as down for
// 13 hours after a redeploy, because nothing had been sent since boot.
const healthzFetch = (answer) => async (url) => {
	assert.ok(String(url).endsWith("/healthz"), `expected a /healthz GET, got ${url}`);
	return { ok: true, status: 200, json: async () => answer };
};

test("readiness comes from the healthz probe, with zero sends", async () => {
	const c = client();
	// Boot, nothing probed yet: enabled but not ready (the monitor's grace
	// period covers this window).
	assert.deepStrictEqual(c.status(), { enabled: true, ready: false });

	global.fetch = healthzFetch({ ok: true, gateway: true, ready: true });
	assert.strictEqual(await c.probe(), true);
	assert.deepStrictEqual(c.status(), { enabled: true, ready: true });

	// A connected gateway process whose session dropped reads as down.
	global.fetch = healthzFetch({ ok: true, gateway: true, ready: false });
	await c.probe();
	assert.deepStrictEqual(c.status(), { enabled: true, ready: false });
});

test("a successful send proves nothing — the bridge 202s with a dead session", async () => {
	global.fetch = async () => ({ ok: true, status: 202 });
	const c = client();
	assert.strictEqual(await c.sendMessageToBoundChannel("chan", "x"), true);
	assert.deepStrictEqual(c.status(), { enabled: true, ready: false });
});

test("a tokenless bridge (dev stack) reads as not configured, not as down", async () => {
	global.fetch = healthzFetch({ ok: true, gateway: false, ready: false });
	const c = client();
	await c.probe();
	assert.deepStrictEqual(c.status(), { enabled: false, ready: false });
});

test("an unreachable bridge reads as down until it answers again", async () => {
	const c = client();
	global.fetch = healthzFetch({ ok: true, gateway: true, ready: true });
	await c.probe();
	assert.deepStrictEqual(c.status(), { enabled: true, ready: true });

	global.fetch = async () => { throw new Error("bridge down"); };
	assert.strictEqual(await c.probe(), false);
	assert.deepStrictEqual(c.status(), { enabled: true, ready: false });

	global.fetch = healthzFetch({ ok: true, gateway: true, ready: true });
	await c.probe();
	assert.deepStrictEqual(c.status(), { enabled: true, ready: true });
});

test("startProbing arms one timer, probes immediately, and is stoppable", async () => {
	let calls = 0;
	global.fetch = async (url) => {
		assert.ok(String(url).endsWith("/healthz"));
		calls += 1;
		return { ok: true, status: 200, json: async () => ({ ok: true, gateway: true, ready: true }) };
	};
	const c = client();
	c.startProbing();
	const timer = c.probeTimer;
	assert.ok(timer, "timer should be armed");
	c.startProbing(); // idempotent: must not stack a second timer
	assert.strictEqual(c.probeTimer, timer);
	c.stopProbing();
	assert.strictEqual(c.probeTimer, null);
	// let the immediate probe settle: exactly one, from the first startProbing
	await new Promise((r) => setTimeout(r, 5));
	assert.strictEqual(calls, 1);
	assert.deepStrictEqual(c.status(), { enabled: true, ready: true });
});

test("the panel path is queued on the same channel chain as chat", async () => {
	const seen = [];
	global.fetch = async (url, opts) => {
		const body = JSON.parse(opts.body);
		if (body.text === "first") await new Promise((r) => setTimeout(r, 30));
		seen.push(body.text ?? "panel");
		return { ok: true, status: 202 };
	};
	const c = client();
	await Promise.all([
		c.sendMessageToBoundChannel("chan", "first"),
		c.updateStatusPanel("chan", { title: "t" }),
	]);
	assert.deepStrictEqual(seen, ["first", "panel"]);
});
