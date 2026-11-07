const test = require("node:test");
const assert = require("node:assert/strict");
const {
	relayUrl,
	base64urlNoPad,
	authSubprotocols,
	decodeAuthToken,
	tokenUsable,
	tokenRemainingMs,
	upgradeStatus,
	classifyRelayFailure,
	classifyDirectFailure,
	serverKeyOf,
	TOKEN_MIN_REMAINING_MS,
	RELAY_429_BACKOFF_MS,
} = require("./relayRoute.js");

// A token in the measured shape: base64url(json).signature, iss/exp in SECONDS.
function makeToken(claims, sig = "c2lnbmF0dXJl") {
	return `${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${sig}`;
}
const NOW = 1_789_000_000_000;
const STEAM = "76561198000000001";

test("relay URL is /socket/{serverId} on companion-rust", () => {
	assert.equal(
		relayUrl("0a1b2c3d-1111-2222-3333-444455556666"),
		"wss://companion-rust.facepunch.com/socket/0a1b2c3d-1111-2222-3333-444455556666",
	);
	// Whatever arrives in a push cannot change the path.
	assert.equal(
		relayUrl("../x?y"),
		"wss://companion-rust.facepunch.com/socket/..%2Fx%3Fy",
	);
});

test("base64url has no padding and no +/ characters", () => {
	// Lengths 1 and 2 mod 3 are the ones standard base64 pads.
	for (const s of ["a", "ab", "abc", "a?>b", "ÿþ"]) {
		const enc = base64urlNoPad(s);
		assert.doesNotMatch(enc, /[=+/]/, `${s} -> ${enc}`);
		assert.equal(Buffer.from(enc, "base64url").toString("utf8"), s);
	}
});

test("auth subprotocols are the measured pair and pass ws's token grammar", () => {
	const token = makeToken({ steamId: STEAM, iss: 1, exp: 2, version: 1 });
	const protocols = authSubprotocols(token);
	assert.equal(protocols.length, 2);
	assert.equal(protocols[0], "rustplus.auth.v1");
	assert.equal(Buffer.from(protocols[1], "base64url").toString("utf8"), token);
	// ws throws a SyntaxError for anything outside this set (incl. "=").
	const wsGrammar = /^[!#$%&'*+\-.0-9A-Z^_`|a-z~]+$/;
	for (const p of protocols) assert.match(p, wsGrammar);
});

test("decodeAuthToken reads steamId, iss, exp (seconds)", () => {
	const token = makeToken({ steamId: STEAM, iss: 1788000000, exp: 1789209600, version: 0 });
	assert.deepEqual(decodeAuthToken(token), {
		steamId: STEAM,
		iss: 1788000000,
		exp: 1789209600,
	});
	// steamId as a number in the JSON still comes back as the exact string.
	const numeric = `${Buffer.from(`{"steamId":${STEAM},"iss":1,"exp":2}`).toString("base64url")}.x`;
	assert.equal(decodeAuthToken(numeric).steamId, STEAM);
});

test("decodeAuthToken refuses anything that is not a two-segment token", () => {
	assert.equal(decodeAuthToken(""), null);
	assert.equal(decodeAuthToken(null), null);
	assert.equal(decodeAuthToken("junk"), null);
	assert.equal(decodeAuthToken("a.b.c"), null);
	assert.equal(decodeAuthToken(".sig"), null);
	assert.equal(decodeAuthToken(`${base64urlNoPad("not json")}.sig`), null);
	assert.equal(decodeAuthToken(makeToken({ iss: 1, exp: 2 })), null, "no steamId");
	assert.equal(decodeAuthToken(makeToken({ steamId: STEAM, iss: 1 })), null, "no exp");
	assert.equal(decodeAuthToken(makeToken({ steamId: "abc", iss: 1, exp: 2 })), null);
});

test("tokens expiring within 10 minutes are not usable", () => {
	const exp = (NOW + TOKEN_MIN_REMAINING_MS) / 1000;
	assert.equal(tokenUsable({ exp }, NOW), true, "exactly 10 min left is usable");
	assert.equal(tokenUsable({ exp: exp - 1 }, NOW), false, "a second under is not");
	assert.equal(tokenUsable({ exp: NOW / 1000 - 60 }, NOW), false, "expired");
	assert.ok(tokenRemainingMs({ exp: NOW / 1000 - 60 }, NOW) < 0);
	assert.equal(tokenUsable(null, NOW), false);
});

test("upgrade status is parsed out of ws's error message", () => {
	assert.equal(upgradeStatus(new Error("Unexpected server response: 403")), 403);
	assert.equal(upgradeStatus(new Error("socket hang up")), null);
	assert.equal(upgradeStatus(undefined), null);
});

// --- the section 2 table, row by row ---

const http = (code) => new Error(`Unexpected server response: ${code}`);

test("401: down, counts toward the gate, no redial until the token changes", () => {
	const f = classifyRelayFailure(http(401));
	assert.equal(f.state, "down");
	assert.equal(f.gate, "refusal");
	assert.equal(f.tokenRefused, true);
	assert.equal(f.definitive, true);
});

test("403: relink_needed, counts toward the gate, token refused", () => {
	const f = classifyRelayFailure(http(403));
	assert.equal(f.state, "relink_needed");
	assert.equal(f.gate, "refusal");
	assert.equal(f.tokenRefused, true);
	assert.equal(f.status, 403);
});

test("404: ask BattleMetrics, does not count toward the gate", () => {
	const f = classifyRelayFailure(http(404));
	assert.equal(f.state, null);
	assert.equal(f.gate, null);
	assert.equal(f.askStatus, true);
	assert.equal(f.tokenRefused, false);
});

test("429: down with a 30 min backoff, counts toward the gate strictly", () => {
	const f = classifyRelayFailure(http(429));
	assert.equal(f.state, "down");
	assert.equal(f.gate, "429");
	assert.equal(f.backoffMs, RELAY_429_BACKOFF_MS);
	assert.equal(RELAY_429_BACKOFF_MS, 30 * 60 * 1000);
	assert.equal(f.tokenRefused, false);
});

test("other 4xx: a protocol change, down, counts toward the gate", () => {
	for (const code of [400, 405, 410, 418]) {
		const f = classifyRelayFailure(http(code));
		assert.equal(f.state, "down", String(code));
		assert.equal(f.gate, "refusal", String(code));
		assert.equal(f.tokenRefused, false, String(code));
	}
});

test("5xx and network failures are transient: no gate, ask BM", () => {
	for (const err of [
		http(500),
		http(502),
		http(503),
		Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
		Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }),
		{ code: "ETIMEDOUT", message: "handshake timed out" },
	]) {
		const f = classifyRelayFailure(err);
		assert.equal(f.state, "down", err.message);
		assert.equal(f.gate, null, err.message);
		assert.equal(f.askStatus, true, err.message);
		assert.equal(f.definitive, false, err.message);
	}
});

test("a 101 ws rejects (no subprotocol echoed) is treated as a protocol change", () => {
	const f = classifyRelayFailure(new Error("Server sent no subprotocol"));
	assert.equal(f.kind, "protocol");
	assert.equal(f.gate, "refusal");
});

test("details never echo a token", () => {
	const token = makeToken({ steamId: STEAM, iss: 1, exp: 2 });
	const f = classifyRelayFailure(new Error(`Unexpected server response: 403`));
	assert.ok(!f.detail.includes(token));
});

// --- direct (legacy) route ---

test("direct: socket hang up / ECONNRESET is a hang-up (the hotfix signature)", () => {
	assert.equal(classifyDirectFailure(new Error("socket hang up")).kind, "hangup");
	assert.equal(classifyDirectFailure({ code: "ECONNRESET", message: "read ECONNRESET" }).kind, "hangup");
	assert.equal(classifyDirectFailure(new Error("socket hang up")).askStatus, false);
});

test("direct: refused / timed out keeps the normal backoff and asks BM", () => {
	for (const err of [
		{ code: "ECONNREFUSED", message: "connect ECONNREFUSED 1.2.3.4:28082" },
		{ code: "ETIMEDOUT", message: "connect ETIMEDOUT" },
		{ code: "ETIMEDOUT", message: "handshake timed out" },
	]) {
		const f = classifyDirectFailure(err);
		assert.equal(f.kind, "unreachable", err.message);
		assert.equal(f.askStatus, true, err.message);
	}
});

test("serverKeyOf: relay:<id> for relay bots, ip:port for legacy ones", () => {
	assert.equal(serverKeyOf({ serverId: "abc", server: "1.2.3.4", port: "28082" }), "relay:abc");
	assert.equal(serverKeyOf({ server: "1.2.3.4", port: "28082" }), "1.2.3.4:28082");
	assert.equal(serverKeyOf({ serverId: null, server: "1.2.3.4", port: 28082 }), "1.2.3.4:28082");
});

// --- review #2: one steamId key, and the readers must agree on it ---

const rawToken = (jsonText) => `${Buffer.from(jsonText).toString("base64url")}.sig`;
const A = "76561198000000001";
const B = "76561198000000002";

test("#2 a token with TWO steamId keys is unusable (JSON.parse keeps the last, a scan the first)", () => {
	assert.equal(decodeAuthToken(rawToken(`{"steamId":"${A}","steamId":"${B}","iss":1,"exp":2}`)), null);
	assert.equal(decodeAuthToken(rawToken(`{"steamId":${A},"iss":1,"steamId":${B},"exp":2}`)), null);
	// An ESCAPED key is the same key to JSON.parse and to Jackson. (The JSON
	// text must carry a literal backslash: a doubled one in this template literal.)
	const escapedKey = `{"steamId":"${A}","steam\\u0049d":"${B}","iss":1,"exp":2}`;
	assert.ok(escapedKey.includes(String.fromCharCode(92) + "u0049"), "the text really carries the escape");
	assert.equal(JSON.parse(escapedKey).steamId, B, "JSON.parse reads the escaped key as steamId");
	assert.equal(decodeAuthToken(rawToken(escapedKey)), null);
	// Escaped first, plain second: still two keys.
	assert.equal(
		decodeAuthToken(rawToken(`{"steam\\u0049d":"${B}","steamId":"${A}","iss":1,"exp":2}`)),
		null,
	);
});

test("#2 a string claim must equal the digits read from the text", () => {
	// The only key decodes to A, but its raw text is an escape, not plain digits.
	const escapedValue = `{"steamId":"\\u0037${A.slice(1)}","iss":1,"exp":2}`;
	assert.ok(escapedValue.includes(String.fromCharCode(92) + "u0037"));
	assert.equal(JSON.parse(escapedValue).steamId, A, "decodes to A");
	assert.equal(decodeAuthToken(rawToken(escapedValue)), null);
	assert.equal(decodeAuthToken(rawToken(`{"steamId":"${A}","iss":1,"exp":2}`)).steamId, A);
});

test("#2 the VALUE \"steamId\" is not a key; other shapes stay unusable", () => {
	assert.equal(
		decodeAuthToken(rawToken(`{"note":"steamId","steamId":"${A}","iss":1,"exp":2}`)).steamId,
		A,
	);
	assert.equal(decodeAuthToken(rawToken(`{"steamId":7.6561198e16,"iss":1,"exp":2}`)), null);
	assert.equal(decodeAuthToken(rawToken(`{"steamId":true,"iss":1,"exp":2}`)), null);
	assert.equal(decodeAuthToken(rawToken(`[{"steamId":"${A}","exp":2}]`)), null);
});

test("#3 relay closed early / silent: failed dials, normal backoff, no gate, ask BM", () => {
	for (const code of ["RELAY_CLOSED_EARLY", "RELAY_SILENT"]) {
		const f = classifyRelayFailure({ code, message: "x" });
		assert.equal(f.state, "down", code);
		assert.equal(f.gate, null, code);
		assert.equal(f.backoffMs, null, code);
		assert.equal(f.askStatus, true, code);
		assert.equal(f.tokenRefused, false, code);
	}
	assert.equal(classifyRelayFailure({ code: "RELAY_CLOSED_EARLY" }).kind, "closed_early");
	assert.equal(classifyRelayFailure({ code: "RELAY_SILENT" }).kind, "silent");
});
