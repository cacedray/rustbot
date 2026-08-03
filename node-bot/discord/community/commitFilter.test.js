const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	isRustPlusRelated,
	newCommitsSince,
	highestChangeset,
	watermarkFromMessages,
	formatCommitLine,
	chunkLines,
} = require("./commitFilter.js");

const commit = (changeset, message, branch = "main", name = "Adam W") => ({
	changeset,
	message,
	branch,
	user: { name },
});

test("isRustPlusRelated matches the companion vocabulary", () => {
	assert.equal(isRustPlusRelated(commit(1, "fixed rustplus pairing")), true);
	assert.equal(isRustPlusRelated(commit(1, "Rust+ camera tweak")), true);
	assert.equal(isRustPlusRelated(commit(1, "companion server fix")), true);
	assert.equal(isRustPlusRelated(commit(1, "CameraRenderer budget")), true);
	assert.equal(isRustPlusRelated(commit(1, "smart alarm retry")), true);
});

test("isRustPlusRelated reads the BRANCH too, since merges hide the subject", () => {
	// "Merge from <branch>" is how most of this work actually lands.
	assert.equal(isRustPlusRelated(commit(1, "Merge from main", "main/companion_fixes")), true);
	assert.equal(isRustPlusRelated(commit(1, "Merge from main", "main/sprays_sorting")), false);
});

test("isRustPlusRelated does NOT fire on ordinary gameplay words", () => {
	// The whole point of a tight keyword list: a ping that cries wolf gets muted.
	assert.equal(isRustPlusRelated(commit(1, "adjusted the player camera fov")), false);
	assert.equal(isRustPlusRelated(commit(1, "pairing socks with boots")), false);
	assert.equal(isRustPlusRelated(commit(1, "admin app list refresh")), false);
	assert.equal(isRustPlusRelated(commit(1, "Merge from satellite_crash")), false);
});

test("isRustPlusRelated survives missing fields", () => {
	assert.equal(isRustPlusRelated({}), false);
	assert.equal(isRustPlusRelated(null), false);
	assert.equal(isRustPlusRelated({ message: 5, branch: null }), false);
});

test("isRustPlusRelated survives being passed straight to Array.filter", () => {
	// filter calls it as (item, index, array), so the index lands in the keywords
	// slot. Caught for real while checking the module against the live feed.
	const page = [commit(1, "companion fix"), commit(2, "sort sprays"), commit(3, "rust+ tweak")];
	assert.deepEqual(page.filter(isRustPlusRelated).map((c) => c.changeset), [1, 3]);
});

test("isRustPlusRelated still honours an explicit keyword list", () => {
	assert.equal(isRustPlusRelated(commit(1, "banana"), ["banana"]), true);
	assert.equal(isRustPlusRelated(commit(1, "companion"), ["banana"]), false);
});

test("newCommitsSince returns only newer commits, OLDEST first", () => {
	// The API answers newest-first; posting in that order reads backwards.
	const page = [commit(105, "c"), commit(104, "b"), commit(103, "a")];
	const out = newCommitsSince(page, 103);
	assert.deepEqual(out.map((c) => c.changeset), [104, 105]);
});

test("newCommitsSince yields nothing on a first run (null watermark)", () => {
	// Otherwise a fresh channel gets flooded with a whole page of history.
	assert.deepEqual(newCommitsSince([commit(105, "c")], null), []);
	assert.deepEqual(newCommitsSince([commit(105, "c")], undefined), []);
});

test("newCommitsSince ignores entries with no usable changeset", () => {
	const page = [commit(105, "ok"), { message: "junk" }, { changeset: "nope" }];
	assert.deepEqual(newCommitsSince(page, 100).map((c) => c.changeset), [105]);
	assert.deepEqual(newCommitsSince(null, 100), []);
});

test("newCommitsSince accepts a numeric string changeset", () => {
	assert.deepEqual(newCommitsSince([{ changeset: "150", message: "x" }], 100).length, 1);
});

test("highestChangeset finds the top of a page", () => {
	assert.equal(highestChangeset([commit(3, "c"), commit(9, "a"), commit(5, "b")]), 9);
	assert.equal(highestChangeset([]), null);
	assert.equal(highestChangeset(null), null);
});

test("watermarkFromMessages recovers the high-water mark from posted text", () => {
	// The channel history is the only state store, so this has to be reliable.
	const texts = ["`#160087` `main` **Adam W**: x\n`#160089` `main` **P**: y", "`#160083` older"];
	assert.equal(watermarkFromMessages(texts), 160089);
});

test("watermarkFromMessages ignores short number-ish noise and junk", () => {
	assert.equal(watermarkFromMessages(["no numbers here", "#12", null, 7]), null);
	assert.equal(watermarkFromMessages([]), null);
	assert.equal(watermarkFromMessages(null), null);
});

test("formatCommitLine tags Rust+ commits and leaves others plain", () => {
	assert.match(formatCommitLine(commit(160087, "companion fix")), /^\*\*\[RUST\+\]\*\* /);
	assert.equal(formatCommitLine(commit(160087, "sort sprays")).startsWith("**[RUST+]**"), false);
});

test("formatCommitLine includes changeset, branch and author", () => {
	const line = formatCommitLine(commit(160087, "sort sprays", "main", "Flavien"));
	assert.match(line, /#160087/);
	assert.match(line, /main/);
	assert.match(line, /Flavien/);
});

test("formatCommitLine flattens newlines and truncates an essay", () => {
	const line = formatCommitLine(commit(1, `${"x".repeat(400)}\nsecond line`));
	assert.equal(line.includes("\n"), false);
	assert.ok(line.length < 260);
});

test("formatCommitLine survives a missing user object", () => {
	assert.match(formatCommitLine({ changeset: 5, message: "hi", branch: "main" }), /unknown/);
});

test("chunkLines keeps every chunk under the cap", () => {
	const lines = Array.from({ length: 60 }, (_, i) => `line ${i} ${"y".repeat(50)}`);
	const chunks = chunkLines(lines, 200);
	assert.ok(chunks.length > 1);
	for (const chunk of chunks) assert.ok(chunk.length <= 200, `chunk too long: ${chunk.length}`);
});

test("chunkLines hard-truncates a single oversized line instead of looping", () => {
	const chunks = chunkLines(["z".repeat(500)], 100);
	assert.equal(chunks.length, 1);
	assert.ok(chunks[0].length <= 100);
});

test("chunkLines returns nothing for no lines", () => {
	assert.deepEqual(chunkLines([], 100), []);
});
