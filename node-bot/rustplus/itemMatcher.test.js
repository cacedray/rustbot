const { test } = require("node:test");
const assert = require("node:assert/strict");
const { matchItem, matchItemId, normalize, editDistance } = require("./itemMatcher.js");
const items = require("../rustItems.json");

const id = (name) => {
	const it = items.find((x) => x.itemName === name);
	if (!it) throw new Error("fixture item not in rustItems.json: " + name);
	return it.itemId;
};
const nameOf = (q) => {
	const it = matchItem(items, q);
	return it ? it.itemName : null;
};

test("exact name (case/space/punct-insensitive) wins", () => {
	assert.equal(nameOf("Sulfur"), "Sulfur");
	assert.equal(nameOf("sulfur"), "Sulfur");
	assert.equal(nameOf("assault rifle"), "Assault Rifle");
	assert.equal(nameOf("  Assault   Rifle  "), "Assault Rifle");
	assert.equal(nameOf("5.56 rifle ammo"), "5.56 Rifle Ammo");
	assert.equal(nameOf("556 rifle ammo"), "5.56 Rifle Ammo"); // punctuation folded
});

test("prefix resolves and prefers the plainest item", () => {
	// "Sulfur", "Sulfur Ore", "Sulfur Component Box" all start with sulf -> shortest.
	assert.equal(nameOf("sulf"), "Sulfur");
	assert.equal(nameOf("sulfu"), "Sulfur");
});

test("aliases map in-game shorthand to the real item", () => {
	assert.equal(nameOf("ak"), "Assault Rifle");
	assert.equal(nameOf("rifle"), "Assault Rifle");
	assert.equal(nameOf("ar"), "Assault Rifle");
	assert.equal(nameOf("c4"), "Timed Explosive Charge");
	assert.equal(nameOf("hqm"), "High Quality Metal");
});

test("substring match when neither exact nor prefix", () => {
	assert.equal(nameOf("headdress"), "Wolf Headdress");
});

test("typos resolve via closest-match", () => {
	assert.equal(nameOf("sulfer"), "Sulfur"); // 1 edit
	assert.equal(nameOf("assault rifel"), "Assault Rifle"); // transposed-ish, within budget
});

test("gibberish returns no match", () => {
	assert.equal(matchItem(items, "zzzznotarealitem"), null);
	assert.equal(matchItem(items, "qwxzptl"), null);
	assert.equal(matchItem(items, ""), null);
	assert.equal(matchItem(items, "   "), null);
});

test("matchItemId returns the id, null when no match", () => {
	assert.equal(matchItemId(items, "Sulfur"), id("Sulfur"));
	assert.equal(matchItemId(items, "ak"), id("Assault Rifle"));
	assert.equal(matchItemId(items, "zzzznotarealitem"), null);
});

test("handles empty / malformed item tables safely", () => {
	assert.equal(matchItem([], "sulfur"), null);
	assert.equal(matchItem(null, "sulfur"), null);
	assert.equal(matchItem([{ itemId: 1 }, null], "sulfur"), null); // no itemName fields
});

test("normalize + editDistance primitives", () => {
	assert.equal(normalize("5.56 Rifle-Ammo!"), "556rifleammo");
	assert.equal(normalize(null), "");
	assert.equal(editDistance("sulfur", "sulfer"), 1);
	assert.equal(editDistance("ab", "ab"), 0);
	assert.equal(editDistance("", "abc"), 3);
});
