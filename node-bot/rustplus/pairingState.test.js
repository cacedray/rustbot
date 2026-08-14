const test = require("node:test");
const assert = require("node:assert");
const {
	PAIRING_FAIL_STREAK,
	PAIRING_RECOVER_STREAK,
	initPairing,
	classifyInfoResponse,
	stepPairing,
	describePairing,
} = require("./pairingState.js");

// --- classifyInfoResponse -------------------------------------------------

test("a real info payload is ok", () => {
	const r = classifyInfoResponse({ info: { name: "S", mapSize: 4500 } });
	assert.deepStrictEqual(r, { verdict: "ok", error: null });
});

test("not_found is a pairing rejection", () => {
	// The exact shape observed on [US East] Facepunch Premium 4, 2026-07-30.
	const r = classifyInfoResponse({ seq: 1, error: { error: "not_found" } });
	assert.deepStrictEqual(r, { verdict: "rejected", error: "not_found" });
});

test("banned is a pairing rejection", () => {
	const r = classifyInfoResponse({ error: { error: "banned" } });
	assert.strictEqual(r.verdict, "rejected");
});

test("an unrecognised error is transient, not a rejection", () => {
	// Shutting a bot down on an error we have never characterised would turn a
	// server hiccup into a support ticket. Only the allowlist latches.
	const r = classifyInfoResponse({ error: { error: "rate_limit" } });
	assert.deepStrictEqual(r, { verdict: "transient", error: "rate_limit" });
});

test("no response at all is transient", () => {
	assert.strictEqual(classifyInfoResponse(null).verdict, "transient");
	assert.strictEqual(classifyInfoResponse(undefined).verdict, "transient");
	assert.strictEqual(classifyInfoResponse({}).verdict, "transient");
});

test("info wins over a stray error field", () => {
	assert.strictEqual(
		classifyInfoResponse({ info: { name: "S" }, error: { error: "not_found" } }).verdict,
		"ok",
	);
});

// --- stepPairing ----------------------------------------------------------

test("one rejection does not latch", () => {
	const { next, event } = stepPairing(initPairing(), "rejected", 1000, "not_found");
	assert.strictEqual(next.broken, false);
	assert.strictEqual(next.rejects, 1);
	assert.strictEqual(event, null);
});

test("the configured streak latches and stamps since + error", () => {
	let s = initPairing();
	let ev = null;
	for (let i = 0; i < PAIRING_FAIL_STREAK; i++) {
		const r = stepPairing(s, "rejected", 5000, "not_found");
		s = r.next;
		ev = r.event;
	}
	assert.strictEqual(s.broken, true);
	assert.strictEqual(s.since, 5000);
	assert.strictEqual(s.error, "not_found");
	assert.strictEqual(ev, "broken");
});

test("the broken event fires exactly once, not on every later rejection", () => {
	let s = initPairing();
	s = stepPairing(s, "rejected", 1000, "not_found").next;
	const latch = stepPairing(s, "rejected", 2000, "not_found");
	assert.strictEqual(latch.event, "broken");
	const after = stepPairing(latch.next, "rejected", 9000, "not_found");
	assert.strictEqual(after.event, null);
	assert.strictEqual(after.next.broken, true);
	// `since` is the moment it broke, not the latest sample.
	assert.strictEqual(after.next.since, 2000);
});

test("an ok verdict clears a pending streak without any event", () => {
	const one = stepPairing(initPairing(), "rejected", 1000, "not_found");
	const back = stepPairing(one.next, "ok", 2000);
	assert.strictEqual(back.event, null);
	assert.strictEqual(back.next.rejects, 0);
	assert.strictEqual(back.next.broken, false);
});

test("a single ok while latched does NOT recover - flip-flop protection", () => {
	// Rustopia 2026-08: a server that dropped the pairing still answered the
	// occasional real getInfo between refusals. One good answer must not
	// un-latch the bot, or full polling resumes against a wall of refusals.
	let s = initPairing();
	s = stepPairing(s, "rejected", 1000, "not_found").next;
	s = stepPairing(s, "rejected", 2000, "not_found").next;
	assert.strictEqual(s.broken, true);
	const r = stepPairing(s, "ok", 3000);
	assert.strictEqual(r.event, null);
	assert.strictEqual(r.next.broken, true);
	assert.strictEqual(r.next.oks, 1);
	// The latch's own metadata survives the pending streak.
	assert.strictEqual(r.next.since, 2000);
	assert.strictEqual(r.next.error, "not_found");
});

test("the configured ok streak recovers", () => {
	let s = initPairing();
	s = stepPairing(s, "rejected", 1000, "not_found").next;
	s = stepPairing(s, "rejected", 2000, "not_found").next;
	let ev = null;
	for (let i = 0; i < PAIRING_RECOVER_STREAK; i++) {
		const r = stepPairing(s, "ok", 3000 + i);
		s = r.next;
		ev = r.event;
	}
	assert.strictEqual(ev, "recovered");
	assert.deepStrictEqual(s, {
		broken: false,
		rejects: 0,
		oks: 0,
		since: 0,
		error: null,
	});
});

test("a rejection mid-recovery-streak resets the streak", () => {
	let s = initPairing();
	s = stepPairing(s, "rejected", 1000, "not_found").next;
	s = stepPairing(s, "rejected", 2000, "not_found").next;
	s = stepPairing(s, "ok", 3000).next;
	assert.strictEqual(s.oks, 1);
	s = stepPairing(s, "rejected", 4000, "not_found").next;
	assert.strictEqual(s.oks, 0);
	assert.strictEqual(s.broken, true);
	// The next lone ok starts over - still no recovery.
	const r = stepPairing(s, "ok", 5000);
	assert.strictEqual(r.event, null);
	assert.strictEqual(r.next.oks, 1);
});

test("a latched state tracks the freshest error", () => {
	let s = initPairing();
	s = stepPairing(s, "rejected", 1000, "not_found").next;
	s = stepPairing(s, "rejected", 2000, "not_found").next;
	s = stepPairing(s, "rejected", 3000, "banned").next;
	assert.strictEqual(s.error, "banned");
	assert.strictEqual(s.since, 2000);
});

test("undefined state is treated as healthy", () => {
	const r = stepPairing(undefined, "ok", 1);
	assert.strictEqual(r.event, null);
	assert.strictEqual(r.next.broken, false);
});

// --- describePairing ------------------------------------------------------

test("describePairing is null while healthy", () => {
	assert.strictEqual(describePairing(initPairing()), null);
	assert.strictEqual(describePairing(null), null);
});

test("describePairing explains a latched not_found", () => {
	let s = initPairing();
	s = stepPairing(s, "rejected", 1, "not_found").next;
	s = stepPairing(s, "rejected", 2, "not_found").next;
	const text = describePairing(s);
	assert.match(text, /no record/i);
	// User-facing copy: no em dashes anywhere (house rule).
	assert.ok(!text.includes("—"), "no em dashes in user-visible copy");
});

test("describePairing never renders undefined for an unknown error", () => {
	const text = describePairing({ broken: true, rejects: 2, since: 1, error: "weird" });
	assert.ok(text && !text.includes("undefined"));
});
