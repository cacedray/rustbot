const { test } = require("node:test");
const assert = require("node:assert/strict");
const { splitForChat } = require("./chatSplit.js");

test("short lines pass through untouched", () => {
	assert.deepEqual(splitForChat("hello"), ["hello"]);
	assert.deepEqual(splitForChat("x".repeat(128)), ["x".repeat(128)]);
});

test("129 chars splits at a word boundary, nothing lost", () => {
	const text = ("word ".repeat(26)).trim(); // 129 chars of words
	const chunks = splitForChat(text);
	assert.equal(chunks.length, 2);
	for (const c of chunks) assert.ok(c.length <= 128, `chunk too long: ${c.length}`);
	assert.equal(chunks.join(" "), text, "no characters lost");
});

test("a spaceless run is hard-split at the limit", () => {
	const text = "a".repeat(300);
	const chunks = splitForChat(text);
	assert.equal(chunks.length, 3);
	assert.equal(chunks[0].length, 128);
	assert.equal(chunks[1].length, 128);
	assert.equal(chunks[2], "a".repeat(44));
});

test("runaway text caps at 3 chunks and marks the truncation", () => {
	const text = ("blah ".repeat(200)).trim(); // ~1000 chars
	const chunks = splitForChat(text);
	assert.equal(chunks.length, 3);
	for (const c of chunks) assert.ok(c.length <= 128);
	assert.match(chunks[2], /\.\.\.$/, "dropped remainder must be visible");
});

test("every chunk respects the limit even with the ... suffix", () => {
	const text = "z".repeat(128 * 3 + 50); // forces suffix onto a full last chunk
	for (const c of splitForChat(text)) assert.ok(c.length <= 128, `chunk ${c.length} > 128`);
});
