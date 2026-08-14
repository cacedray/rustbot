const { test } = require("node:test");
const assert = require("node:assert");
const { parseEgressEndpoints, EgressPool } = require("./egressPool");

test("unset/empty env parses to direct only", () => {
	for (const env of [undefined, null, "", "  ", ","]) {
		const eps = parseEgressEndpoints(env);
		assert.deepStrictEqual(eps, [{ id: "direct", url: null }]);
	}
});

test("proxy URLs parse with credential-free labels, direct first", () => {
	const eps = parseEgressEndpoints(
		"socks5://user:secret@1.2.3.4:1080, socks5://5.6.7.8:9999",
	);
	assert.strictEqual(eps.length, 3);
	assert.strictEqual(eps[0].id, "direct");
	assert.strictEqual(eps[1].id, "1.2.3.4:1080");
	assert.ok(!JSON.stringify(eps.map((e) => e.id)).includes("secret"));
	assert.strictEqual(eps[2].id, "5.6.7.8:9999");
	assert.strictEqual(eps[2].url, "socks5://5.6.7.8:9999");
});

test("unparseable URL falls back to an indexed label", () => {
	const eps = parseEgressEndpoints("not a url");
	assert.strictEqual(eps[1].id, "proxy1");
});

test("single-endpoint pool always assigns direct, never overflows below cap", () => {
	const pool = new EgressPool(parseEgressEndpoints(""), 5);
	for (let i = 0; i < 5; i++) {
		const a = pool.assign(`bot${i}`, "s1:1");
		assert.strictEqual(a.endpoint.id, "direct");
		assert.strictEqual(a.overflow, false);
	}
	assert.strictEqual(pool.assign("bot5", "s1:1").overflow, true);
});

test("assignment is sticky across re-dials", () => {
	const pool = new EgressPool(parseEgressEndpoints("socks5://1.2.3.4:1080"), 1);
	const first = pool.assign("botA", "s1:1");
	// Fill the other endpoint so a non-sticky re-assign would move botA.
	pool.assign("botB", "s1:1");
	const again = pool.assign("botA", "s1:1");
	assert.strictEqual(again.endpoint.id, first.endpoint.id);
	assert.strictEqual(again.overflow, false);
});

test("fills direct first, spills to proxy at capacity, counts per server", () => {
	const pool = new EgressPool(parseEgressEndpoints("socks5://1.2.3.4:1080"), 2);
	const ids = ["b1", "b2", "b3", "b4"].map(
		(b) => pool.assign(b, "s1:1").endpoint.id,
	);
	assert.deepStrictEqual(ids, ["direct", "direct", "1.2.3.4:1080", "1.2.3.4:1080"]);
	// A different game server has its own counts — direct again.
	assert.strictEqual(pool.assign("b5", "s2:1").endpoint.id, "direct");
});

test("release frees the slot for the same server", () => {
	const pool = new EgressPool(parseEgressEndpoints("socks5://1.2.3.4:1080"), 1);
	assert.strictEqual(pool.assign("b1", "s1:1").endpoint.id, "direct");
	assert.strictEqual(pool.assign("b2", "s1:1").endpoint.id, "1.2.3.4:1080");
	assert.strictEqual(pool.assign("b3", "s1:1").overflow, true);
	pool.release("b1");
	pool.release("b3");
	assert.strictEqual(pool.assign("b4", "s1:1").endpoint.id, "direct");
	assert.strictEqual(pool.assign("b4", "s1:1").overflow, false);
});

test("server change on a rebuilt bot re-allocates instead of keeping the old slot", () => {
	const pool = new EgressPool(parseEgressEndpoints("socks5://1.2.3.4:1080"), 5);
	pool.assign("b1", "s1:1");
	pool.assign("b1", "s2:1");
	assert.deepStrictEqual(pool.countsFor("s1:1"), [0, 0]);
	assert.deepStrictEqual(pool.countsFor("s2:1"), [1, 0]);
});

test("snapshot reports endpoints and per-server distribution", () => {
	const pool = new EgressPool(parseEgressEndpoints("socks5://1.2.3.4:1080"), 5);
	pool.assign("b1", "s1:1");
	pool.assign("b2", "s1:1");
	const snap = pool.snapshot();
	assert.deepStrictEqual(snap.endpoints, ["direct", "1.2.3.4:1080"]);
	assert.strictEqual(snap.capacityPerEndpoint, 5);
	assert.deepStrictEqual(snap.perServer["s1:1"], [2, 0]);
});
