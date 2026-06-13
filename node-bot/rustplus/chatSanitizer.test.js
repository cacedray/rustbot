const { test } = require("node:test");
const assert = require("node:assert/strict");
const { sanitizeForChat } = require("./chatSanitizer.js");

// Regression tests for the bug that motivated this module: Rust servers drop team
// messages containing non-ASCII with {error:"message_not_sent"}. Each case below
// was an actual rejected (or safe) line observed in the live [tracker] logs.

test("leaves pure ASCII untouched", () => {
	assert.equal(sanitizeForChat("DeyX67 left the server."), "DeyX67 left the server.");
	assert.equal(sanitizeForChat("Now tracking DeyX67 (currently online)."), "Now tracking DeyX67 (currently online).");
});

test("converts em/en dashes to a hyphen", () => {
	assert.equal(
		sanitizeForChat("Multiple matches — re-run with an id: GOD"),
		"Multiple matches - re-run with an id: GOD",
	);
	assert.equal(sanitizeForChat("a–b"), "a-b");
});

test("replaces CJK names with ? so the line still sends", () => {
	assert.equal(
		sanitizeForChat("教父 The Godfather left the server."),
		"? The Godfather left the server.",
	);
});

test("folds accents to ASCII", () => {
	assert.equal(sanitizeForChat("café résumé naïve"), "cafe resume naive");
});

test("replaces emoji with ?", () => {
	assert.equal(sanitizeForChat("hello 😀 world"), "hello ? world");
});

test("normalizes smart quotes and ellipsis", () => {
	assert.equal(sanitizeForChat("“hi” ‘there’…"), '"hi" \'there\'...');
});

test("collapses newlines/tabs to spaces", () => {
	assert.equal(sanitizeForChat("line1\nline2\tend"), "line1 line2 end");
});

test("handles null/undefined without throwing", () => {
	assert.equal(sanitizeForChat(null), "");
	assert.equal(sanitizeForChat(undefined), "");
});

test("output is always pure printable ASCII", () => {
	const samples = ["教父 — café 😀 „quote“", "‮RTL", "normal text"];
	for (const s of samples) {
		assert.match(sanitizeForChat(s), /^[\x20-\x7E]*$/);
	}
});
