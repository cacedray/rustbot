const { test } = require("node:test");
const assert = require("node:assert/strict");
const RustCommandHandler = require("./RustCommandHandler.js");

// !help used to go out as one 363-char line, which Rust truncates around 128 —
// everything from !toggle onwards never reached the player. It now splits.

function newHandler(sent) {
	const bot = {
		sendTeamMessage: (m) => sent.push(m),
		log: { info() {}, warn() {} },
	};
	return new RustCommandHandler(null, bot, {
		logChat() {},
		sendMessageToBoundChannels() {},
	});
}

function helpLines() {
	const sent = [];
	newHandler(sent).dispatch("!help", "Nils");
	return sent;
}

test("!help splits into lines Rust can actually render", () => {
	const lines = helpLines();
	assert.ok(lines.length > 1);
	for (const line of lines) assert.ok(line.length <= 128, `${line.length}: ${line}`);
	assert.match(lines[0], /^Available commands: !pop/);
});

test("!help still advertises every visible command, and no hidden one", () => {
	const all = helpLines().join(" ");
	for (const cmd of ["!pop", "!upkeep", "!toggle", "!gadd", "!tgroups", "!discord"]) {
		assert.ok(all.includes(cmd), `missing ${cmd}`);
	}
	// Legacy long forms stay dispatchable but out of the roster.
	for (const hidden of ["!adddevice", "!groupadd", "!togglegroup", "!officer", "!unofficer"]) {
		assert.ok(!all.includes(hidden), `should be hidden: ${hidden}`);
	}
});

// Rust+ stopped sending vending-machine and event map markers in 2026-08
// (rust_reboot/main #159958), so these commands were DELETED rather than left to
// answer "not seen" forever. This is the tripwire against one being reintroduced
// from an old branch without the data behind it.
test("commands Rust+ no longer carries data for are gone, not just hidden", () => {
	const sent = [];
	const handler = newHandler(sent);
	handler.dispatch("!help", "Nils");
	const all = sent.join(" ");
	for (const cmd of [
		"!heli",
		"!cargo",
		"!small",
		"!large",
		"!price",
		"!find",
		"!compete",
		"!watch",
		"!unwatch",
		"!watchlist",
	]) {
		// Word boundary: "!watch" is a prefix of "!watchlist".
		assert.ok(!new RegExp(`${cmd}\\b`).test(all), `still advertised: ${cmd}`);
		assert.equal(handler.commands[cmd], undefined, `still dispatchable: ${cmd}`);
	}
	// The stub bot has none of their implementations, so any of them firing
	// would throw rather than fail an assertion.
	const before = sent.length;
	handler.dispatch("!price sulfur", "Nils");
	handler.dispatch("!heli", "Nils");
	assert.equal(sent.length, before, "an unknown command answers nothing at all");
});
