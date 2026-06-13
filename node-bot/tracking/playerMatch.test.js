const { test } = require("node:test");
const assert = require("node:assert/strict");
const { tokens, searchTerm, rankCandidates, pickMatch } = require("./playerMatch.js");

// Real-ish candidate pool from a BM "perc" search on a busy server.
const pool = [
	{ id: "951445599", name: "perc" },
	{ id: "1151521816", name: "Perc" },
	{ id: "984987853", name: "Perc Cobain" },
	{ id: "959579815", name: "Perc Johnson" },
	{ id: "1189939337", name: "[IDF] Skibussy" },
	{ id: "973829322", name: "[idf] Hedgehog" },
	{ id: "55555", name: "[IDF] perc" },
];

test("tokens + searchTerm strip clan tags and pick the distinctive token", () => {
	assert.deepEqual(tokens("[IDF] perc"), ["idf", "perc"]);
	assert.equal(searchTerm("[IDF] perc"), "perc"); // clan tag dropped
	assert.equal(searchTerm("perc"), "perc");
	assert.equal(searchTerm("Perc Cobain"), "cobain"); // longest distinctive token
	assert.equal(searchTerm("[CLAN]"), "clan"); // falls back when only a tag is given
});

test("'[IDF] perc' auto-resolves to the [IDF] perc, not a random perc", () => {
	const r = pickMatch(pool, "[IDF] perc");
	assert.equal(r.type, "one");
	assert.equal(r.player.id, "55555");
	assert.equal(r.player.name, "[IDF] perc");
});

test("a bare common name stays ambiguous (many equal matches)", () => {
	const r = pickMatch(pool, "perc");
	assert.equal(r.type, "many");
	// exact "perc" entries rank above "Perc Cobain"/"Perc Johnson"
	assert.equal(r.candidates[0].name.toLowerCase(), "perc");
	assert.ok(r.candidates.length <= 15);
});

test("non-Latin names tokenize and match (Cyrillic, CJK)", () => {
	// A plain [a-z0-9] tokenizer would strip these to nothing and never match.
	assert.deepEqual(tokens("Тазалаг"), ["тазалаг"]);
	assert.equal(searchTerm("Тазалаг"), "тазалаг");

	const pool = [
		{ id: "1", name: "Тазалаг" },
		{ id: "2", name: "教父 Godfather" },
		{ id: "3", name: "perc" },
	];
	assert.deepEqual(pickMatch(pool, "Тазалаг"), {
		type: "one",
		player: { id: "1", name: "Тазалаг" },
	});
	const cjk = pickMatch(pool, "教父");
	assert.equal(cjk.type, "one");
	assert.equal(cjk.player.id, "2");
});

test("a distinctive second name resolves cleanly", () => {
	const r = pickMatch(pool, "perc cobain");
	assert.equal(r.type, "one");
	assert.equal(r.player.name, "Perc Cobain");
});

test("no token match -> none", () => {
	assert.equal(pickMatch(pool, "zzqwx").type, "none");
	assert.equal(pickMatch([], "perc").type, "none");
});

test("online players win ties and surface in the ambiguous list", () => {
	const withOnline = [
		{ id: "a", name: "perc", online: false },
		{ id: "b", name: "perc", online: true },
		{ id: "c", name: "perc", online: false },
	];
	const ranked = rankCandidates(withOnline, "perc");
	assert.equal(ranked[0].id, "b"); // online one floats up among equal matches
});

test("strong subset is exposed for online tie-breaking by the caller", () => {
	const r = pickMatch(pool, "perc");
	// every 'strong' entry actually contains the token
	assert.ok(r.strong.every((c) => c.name.toLowerCase().includes("perc")));
});
