const { test } = require("node:test");
const assert = require("node:assert/strict");
const RustCommandHandler = require("./RustCommandHandler.js");

// !help used to go out as one 363-char line, which Rust truncates around 128 —
// everything from !toggle onwards never reached the player. It now splits.

function helpLines() {
	const sent = [];
	const bot = { sendTeamMessage: (m) => sent.push(m), log: { info() {} } };
	const handler = new RustCommandHandler(null, bot, {
		logChat() {},
		sendMessageToBoundChannels() {},
	});
	handler.dispatch("!help", "Nils");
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
	for (const cmd of ["!pop", "!compete", "!toggle", "!gadd", "!tgroups", "!discord"]) {
		assert.ok(all.includes(cmd), `missing ${cmd}`);
	}
	// Legacy long forms stay dispatchable but out of the roster.
	for (const hidden of ["!adddevice", "!groupadd", "!togglegroup"]) {
		assert.ok(!all.includes(hidden), `should be hidden: ${hidden}`);
	}
});
