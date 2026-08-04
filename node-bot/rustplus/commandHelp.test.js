const { test } = require("node:test");
const assert = require("node:assert/strict");
const RustCommandHandler = require("./RustCommandHandler.js");
const { SHELVED_COMMANDS, SHELVED_NOTICE } = require("./shelvedCommands.js");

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
	for (const hidden of ["!adddevice", "!groupadd", "!togglegroup"]) {
		assert.ok(!all.includes(hidden), `should be hidden: ${hidden}`);
	}
});

test("!help does not advertise a command Rust+ no longer has data for", () => {
	const all = helpLines().join(" ");
	for (const cmd of SHELVED_COMMANDS) {
		// Word boundary: "!watch" is a prefix of "!watchlist", and "!find" would
		// otherwise be satisfied by nothing at all once both are gone.
		assert.ok(
			!new RegExp(`${cmd}\\b`).test(all),
			`shelved command still advertised: ${cmd}`,
		);
	}
});

test("a shelved command answers once with why, then goes quiet", () => {
	const sent = [];
	const handler = newHandler(sent);
	handler.dispatch("!heli", "Nils");
	assert.deepEqual(sent, [SHELVED_NOTICE]);

	// Same bot, more shelved commands: the notice costs 2 Rust+ tokens a send,
	// so spamming !price must not turn into an amplifier.
	handler.dispatch("!price", "Nils");
	handler.dispatch("!cargo", "Nils");
	assert.equal(sent.length, 1);

	// The notice must survive Rust's chat rules, which is why it is one line.
	assert.ok(SHELVED_NOTICE.length <= 128);
	// eslint-disable-next-line no-control-regex
	assert.ok(/^[\x00-\x7F]*$/.test(SHELVED_NOTICE), "must be ASCII");
});

test("a shelved command never reaches its implementation", () => {
	const sent = [];
	const handler = newHandler(sent);
	// Any of these firing would throw: the bot stub has none of these methods.
	for (const cmd of SHELVED_COMMANDS) handler.dispatch(`${cmd} sulfur`, "Nils");
	assert.equal(sent.length, 1, "exactly one notice for the whole burst");
});
