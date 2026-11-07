const test = require("node:test");
const assert = require("node:assert/strict");
const { TokenRefusals, refusalKey } = require("./authTokens.js");

const NOW = 1_789_000_000_000;
const nowSec = NOW / 1000;
const DAY = 24 * 60 * 60;
const A = "76561198000000001";
const B = "76561198000000002";

function token(steamId, issSec, expSec, sig = "sig") {
	const claims = { steamId, exp: expSec, version: 0 };
	if (issSec != null) claims.iss = issSec;
	return `${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${sig}`;
}

function refusals(now = NOW) {
	let t = now;
	const r = new TokenRefusals({ now: () => t });
	r.advance = (ms) => {
		t += ms;
	};
	return r;
}

test("a refusal is keyed by (steamId, iss): every copy of the token reads refused", () => {
	const r = refusals();
	const t = token(A, nowSec, nowSec + 14 * DAY);
	assert.equal(r.get(t), null);
	assert.equal(r.mark(t, 403), true);
	assert.equal(r.get(t).status, 403);
	// The same token held by another bot is the same token: refused for it too.
	assert.equal(r.get(String(t)).status, 403);
});

test("the account's NEXT token (new iss) is not refused; nor is another account's", () => {
	const r = refusals();
	r.mark(token(A, nowSec, nowSec + DAY), 403);
	assert.equal(r.get(token(A, nowSec + 60, nowSec + 14 * DAY)), null, "a later iss is a new token");
	assert.equal(r.get(token(B, nowSec, nowSec + DAY)), null, "another account");
});

test("clear(steamId, iss) undoes a mark (the gate tripped around it)", () => {
	const r = refusals();
	const t = token(A, nowSec, nowSec + DAY);
	r.mark(t, 403);
	assert.equal(r.clear(A, nowSec + 1), false, "another iss");
	assert.equal(r.clear(B, nowSec), false, "another account");
	assert.equal(r.clear(A, nowSec), true);
	assert.equal(r.get(t), null);
	assert.equal(r.clear(A, null), false);
});

test("a token without an iss is keyed by a hash of it, never by the token", () => {
	const r = refusals();
	const t1 = token(A, null, nowSec + DAY, "one");
	const t2 = token(A, null, nowSec + DAY, "two");
	assert.equal(r.mark(t1, 401), true);
	assert.equal(r.get(t1).status, 401);
	assert.equal(r.get(t2), null, "a different token with no iss is not refused");
	const key = refusalKey({ steamId: A, iss: null }, t1);
	assert.match(key, /^76561198000000001:h[0-9a-f]{16}$/);
	assert.ok(!key.includes("one"));
});

test("unreadable tokens are never marked", () => {
	const r = refusals();
	assert.equal(r.mark("junk", 403), false);
	assert.equal(r.get("junk"), null);
	assert.deepEqual(r.snapshot(), []);
});

test("snapshot carries claims, never the token; marks are pruned a day after expiry", () => {
	const r = refusals();
	const t = token(A, nowSec, nowSec + 60, "SECRETSIG");
	r.mark(t, 403);
	const snap = r.snapshot();
	assert.deepEqual(snap.map((m) => [m.steamId, m.iss, m.status]), [[A, nowSec, 403]]);
	assert.ok(!JSON.stringify(snap).includes("SECRETSIG"));
	assert.ok(!JSON.stringify(snap).includes(t));
	r.advance(60 * 1000 + DAY * 1000 + 1);
	assert.deepEqual(r.snapshot(), [], "expired a day ago: nothing left to protect");
});
