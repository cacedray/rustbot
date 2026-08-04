const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	SLASH_COMMANDS,
	toApplicationCommands,
	buildInGameCommand,
} = require("./slashCommands.js");
const RustCommandHandler = require("../rustplus/RustCommandHandler.js");

test("every slash command maps to a known in-game ! command", () => {
	// Names must be valid Discord command names (lowercase, no spaces) and unique.
	const seen = new Set();
	for (const c of SLASH_COMMANDS) {
		assert.match(c.name, /^[a-z]+$/, `bad command name: ${c.name}`);
		assert.ok(c.description && c.description.length <= 100, `bad desc: ${c.name}`);
		assert.ok(!seen.has(c.name), `duplicate command: ${c.name}`);
		seen.add(c.name);
	}
	for (const n of ["pop", "time", "wipe", "track", "upkeep"]) assert.ok(seen.has(n));
});

// The registry and the in-game dispatch table are two lists of the same thing.
// Drifting apart is how Discord ends up offering /price for a command the bot
// no longer has — which is exactly what happened when Rust+ dropped the shop
// and event markers.
test("every registered slash command still exists in-game", () => {
	const rustBot = { log: { warn() {}, info() {} }, sendTeamMessage() {} };
	const handler = new RustCommandHandler({}, rustBot, {});
	handler.dispatch("!noop", "tester"); // builds the command table
	const inGame = new Set(Object.keys(handler.commands));
	for (const c of SLASH_COMMANDS) {
		assert.ok(inGame.has(`!${c.name}`), `/${c.name} has no in-game !${c.name}`);
	}
});

test("toApplicationCommands builds a valid payload shape", () => {
	const payload = toApplicationCommands();
	assert.equal(payload.length, SLASH_COMMANDS.length);

	const pop = payload.find((c) => c.name === "pop");
	assert.equal(pop.options, undefined); // no-arg command has no options

	const track = payload.find((c) => c.name === "track");
	assert.equal(track.options.length, 1);
	assert.equal(track.options[0].type, 3); // STRING
	assert.equal(track.options[0].name, "player");
	assert.equal(track.options[0].required, true);
});

test("buildInGameCommand forwards the arg verbatim, trims, handles no-arg", () => {
	assert.equal(buildInGameCommand("pop", null), "!pop");
	assert.equal(buildInGameCommand("pop", undefined), "!pop");
	assert.equal(buildInGameCommand("tracklist", ""), "!tracklist");
	assert.equal(buildInGameCommand("upkeep", "main"), "!upkeep main");
	assert.equal(buildInGameCommand("upkeep", "  big base  "), "!upkeep big base");
	assert.equal(buildInGameCommand("track", "76561198000001001"), "!track 76561198000001001");
});

test("arg-bearing commands all declare a string option", () => {
	for (const c of SLASH_COMMANDS) {
		if (!c.arg) continue;
		const built = toApplicationCommands([c])[0];
		assert.equal(built.options[0].type, 3);
		assert.ok(typeof built.options[0].required === "boolean");
	}
});
