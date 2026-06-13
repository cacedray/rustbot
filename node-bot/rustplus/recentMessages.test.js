const { test } = require("node:test");
const assert = require("node:assert/strict");
const { RecentMessages } = require("./recentMessages.js");

test("consume matches a remembered line exactly once", () => {
	const r = new RecentMessages();
	r.remember("Currently 5 out of 100 playing.");
	assert.equal(r.consume("Currently 5 out of 100 playing."), true);
	// already consumed -> no second match (so a later identical player line reads as player)
	assert.equal(r.consume("Currently 5 out of 100 playing."), false);
});

test("non-remembered lines never match (a player typing isn't 'BOT')", () => {
	const r = new RecentMessages();
	r.remember("BOT line");
	assert.equal(r.consume("hello team"), false);
});

test("duplicate sends pair up one-for-one", () => {
	const r = new RecentMessages();
	r.remember("gg");
	r.remember("gg");
	assert.equal(r.consume("gg"), true);
	assert.equal(r.consume("gg"), true);
	assert.equal(r.consume("gg"), false);
});

test("oldest entries drop once over capacity", () => {
	const r = new RecentMessages(2);
	r.remember("a");
	r.remember("b");
	r.remember("c"); // evicts "a"
	assert.equal(r.consume("a"), false);
	assert.equal(r.consume("b"), true);
	assert.equal(r.consume("c"), true);
});
