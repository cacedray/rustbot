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

test("disabled with no bridge url, and status reflects reachability", async () => {
	const off = new BridgeClient("", "k".repeat(16));
	assert.deepStrictEqual(off.status(), { enabled: false, ready: false });
	assert.strictEqual(await off.sendMessageToBoundChannel("chan", "x"), false);

	global.fetch = async () => ({ ok: true, status: 202 });
	const on = client();
	// null until something has actually been tried — "not asked yet" is not "down".
	assert.deepStrictEqual(on.status(), { enabled: true, ready: false });
	await on.sendMessageToBoundChannel("chan", "x");
	assert.deepStrictEqual(on.status(), { enabled: true, ready: true });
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
