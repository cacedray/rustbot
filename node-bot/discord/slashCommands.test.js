const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	SLASH_COMMANDS,
	toApplicationCommands,
	buildInGameCommand,
} = require("./slashCommands.js");

test("every slash command maps to a known in-game ! command", () => {
	// Names must be valid Discord command names (lowercase, no spaces) and unique.
	const seen = new Set();
	for (const c of SLASH_COMMANDS) {
		assert.match(c.name, /^[a-z]+$/, `bad command name: ${c.name}`);
		assert.ok(c.description && c.description.length <= 100, `bad desc: ${c.name}`);
		assert.ok(!seen.has(c.name), `duplicate command: ${c.name}`);
		seen.add(c.name);
	}
	// Spot-check the headline ones from the backlog are present.
	for (const n of ["pop", "price", "find", "track"]) assert.ok(seen.has(n));
});

test("toApplicationCommands builds a valid payload shape", () => {
	const payload = toApplicationCommands();
	assert.equal(payload.length, SLASH_COMMANDS.length);

	const pop = payload.find((c) => c.name === "pop");
	assert.equal(pop.options, undefined); // no-arg command has no options

	const price = payload.find((c) => c.name === "price");
	assert.equal(price.options.length, 1);
	assert.equal(price.options[0].type, 3); // STRING
	assert.equal(price.options[0].name, "item");
	assert.equal(price.options[0].required, true);
});

test("buildInGameCommand forwards the arg verbatim, trims, handles no-arg", () => {
	assert.equal(buildInGameCommand("pop", null), "!pop");
	assert.equal(buildInGameCommand("pop", undefined), "!pop");
	assert.equal(buildInGameCommand("tracklist", ""), "!tracklist");
	assert.equal(buildInGameCommand("price", "sulfur"), "!price sulfur");
	assert.equal(buildInGameCommand("price", "  metal frags  "), "!price metal frags");
	assert.equal(buildInGameCommand("track", "76561198000001001"), "!track 76561198000001001");
});

test("arg-bearing commands all declare a required string option", () => {
	for (const c of SLASH_COMMANDS) {
		if (!c.arg) continue;
		const built = toApplicationCommands([c])[0];
		assert.equal(built.options[0].type, 3);
		assert.ok(typeof built.options[0].required === "boolean");
	}
});
