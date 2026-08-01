const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const RustPlusBot = require("./RustPlusBot.js");

// The pairing latch deliberately keeps the SAME socket alive while it holds, so
// recovery ran startUp() against the emitter that already had a team-message
// listener on it. Nothing removed the first, so every break-and-recover cycle
// added another: `!toggle door` ran two read-then-invert flips that race, each
// player line got two chat-log rows and two Discord posts, and the bot's own
// replies came back as PLAYER rows under the owner's name because
// consumeBotEcho is one-shot.

function makeBot() {
	const bot = Object.create(RustPlusBot.prototype);
	bot.botId = "b1";
	bot.log = { info() {}, warn() {}, error() {} };
	bot.discordChannel = null;
	bot.handled = [];
	bot.guard = (_label, fn) => fn();
	bot.RustCommandHandler = {
		handleTeamMessage: (message) => bot.handled.push(message),
	};
	bot.rustplus = new EventEmitter();
	return bot;
}

const teamLine = (text) => ({ broadcast: { teamMessage: { message: { message: text } } } });

test("attaching twice to one socket still dispatches a line once", () => {
	const bot = makeBot();

	bot.handleTeamCommands();
	bot.handleTeamCommands(); // what pairing recovery does
	bot.rustplus.emit("message", teamLine("!toggle door"));

	assert.equal(bot.handled.length, 1);
	assert.equal(bot.rustplus.listenerCount("message"), 1);
});

test("a flapping server cannot stack listeners without limit", () => {
	const bot = makeBot();

	for (let cycle = 0; cycle < 10; cycle++) bot.handleTeamCommands();
	bot.rustplus.emit("message", teamLine("!pop"));

	assert.equal(bot.handled.length, 1);
});

test("a reconnect gets its own listener", () => {
	const bot = makeBot();
	bot.handleTeamCommands();

	// A real reconnect builds a new RustPlus instance.
	bot.cleanupRustplusInstance();
	bot.rustplus = new EventEmitter();
	bot.handleTeamCommands();
	bot.rustplus.emit("message", teamLine("!pop"));

	assert.equal(bot.handled.length, 1);
	assert.equal(bot.rustplus.listenerCount("message"), 1);
});

test("nothing to attach to is not an error", () => {
	const bot = makeBot();
	bot.rustplus = null;

	assert.doesNotThrow(() => bot.handleTeamCommands());
});
