const { test } = require("node:test");
const assert = require("node:assert/strict");
const { sanitizeForChat, untagPlaceholders } = require("./chatSanitizer.js");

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

// --- TextMeshPro placeholder swallowing ---
// Rust chat parses <...> as a rich-text tag, so "Save it: !add <name>" arrived
// in game as "Save it: !add" — the hint's whole point, gone. Observed live on
// the storage-monitor pairing line (2026-07-22).

test("re-brackets placeholders so the hint survives Rust's rich-text parser", () => {
	assert.equal(
		sanitizeForChat("Storage Monitor paired (id 708673735). Save it: !add <name>"),
		"Storage Monitor paired (id 708673735). Save it: !add [name]",
	);
	assert.equal(
		sanitizeForChat("Wrong syntax! Use !gadd <groupname> <devicename>"),
		"Wrong syntax! Use !gadd [groupname] [devicename]",
	);
});

test("untagPlaceholders leaves ordinary text and lone angle brackets alone", () => {
	assert.equal(untagPlaceholders("no tags here"), "no tags here");
	assert.equal(untagPlaceholders("5 < 7 and 9 > 2"), "5 < 7 and 9 > 2");
	assert.equal(untagPlaceholders("a <3"), "a <3"); // unclosed: not a tag
	// A relayed Discord mention is tag-shaped too — Rust would eat it the same
	// way, so it gets the same treatment.
	assert.equal(untagPlaceholders("hey <@1234>"), "hey [@1234]");
});

test("placeholder fix runs before the ASCII fold, not instead of it", () => {
	assert.equal(sanitizeForChat("Use !track <naïve>"), "Use !track [naive]");
});
