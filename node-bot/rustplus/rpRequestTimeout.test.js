const { test } = require("node:test");
const assert = require("node:assert/strict");
const RustPlusBot = require("./RustPlusBot.js");

// rpRequest's give-up timer must be a STATIC on the class. The 2026-08 mixin
// split moved the constant into deviceMaintenance.js's module exports — which
// Object.assign lands on the PROTOTYPE, invisible to the static read — and
// setTimeout(undefined) means ~1ms, so every Rust+ read resolved null before
// the server could answer. Every other test file fakes rustplus with
// SYNCHRONOUS callbacks (and deviceFlow.test.js sets the static itself), which
// is exactly why only a fresh require plus a delayed answer catches this.
// This file must NOT override ENTITY_INFO_TIMEOUT_MS.

test("ENTITY_INFO_TIMEOUT_MS is a real timeout on the class itself", () => {
	assert.ok(
		Number(RustPlusBot.ENTITY_INFO_TIMEOUT_MS) >= 1000,
		"static missing or too small - rpRequest would null every slow answer",
	);
});

test("rpRequest waits out an answer that takes network time", async () => {
	const bot = Object.create(RustPlusBot.prototype);
	const msg = await bot.rpRequest((cb) =>
		setTimeout(() => cb({ response: { ok: true } }), 30),
	);
	assert.deepEqual(msg, { response: { ok: true } });
});

// Runs LAST in this file (node:test is sequential within a file), and restores
// the static so it can't leak into the tests above on a re-run.
test("rpRequest still gives up on a request nobody answers", async () => {
	const prev = RustPlusBot.ENTITY_INFO_TIMEOUT_MS;
	RustPlusBot.ENTITY_INFO_TIMEOUT_MS = 20;
	try {
		const bot = Object.create(RustPlusBot.prototype);
		assert.equal(await bot.rpRequest(() => {}), null);
	} finally {
		RustPlusBot.ENTITY_INFO_TIMEOUT_MS = prev;
	}
});
