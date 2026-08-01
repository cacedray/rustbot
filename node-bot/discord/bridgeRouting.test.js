const { test } = require("node:test");
const assert = require("node:assert/strict");
const DiscordBot = require("./DiscordBot.js");

// Two problems on one line. `!pair <token>` is a live one-time credential, and
// every Discord message was forwarded to the connector as an in-game command —
// so the token was written verbatim into the chat transcript of whichever bot
// happened to be bound to that channel, visible to THAT bot's owner in the admin
// panel and streamed live to their dashboard. It was also logged at info level.
// Bridge commands have nothing to run in game; botCommands.execute already
// handled them.

function rig() {
	const seen = { commands: [], relayed: [], bridge: [] };
	const bot = Object.create(DiscordBot.prototype);
	bot.client = {
		handlers: {},
		on(event, fn) {
			this.handlers[event] = fn;
		},
	};
	bot.botCommands = { execute: (args, message) => seen.bridge.push(args[0]) };
	bot.botManager = {
		handleDiscordCommand: (channelId, content) => seen.commands.push(content),
		relayDiscordChat: (channelId, user, text) => seen.relayed.push(text),
	};
	bot.listenToMessages();
	const post = (content) =>
		bot.client.handlers.messageCreate({
			content,
			channelId: "c1",
			author: { bot: false, id: "u1", username: "nils" },
		});
	return { seen, post };
}

test("a pairing token never reaches the in-game command path", () => {
	const { seen, post } = rig();

	post("!pair ABC123XYZ");

	assert.deepEqual(seen.commands, [], "the token would land in another tenant's chat log");
	assert.deepEqual(seen.bridge, ["pair"], "the bridge still handles it");
});

test("the other bridge-only commands stop at the bridge too", () => {
	const { seen, post } = rig();

	post("!bind my-server");
	post("!switch my-server");
	post("!test");

	assert.deepEqual(seen.commands, []);
	assert.equal(seen.bridge.length, 3);
});

test("in-game commands still go through", () => {
	const { seen, post } = rig();

	post("!pop");
	post("!track someone");

	assert.deepEqual(seen.commands, ["!pop", "!track someone"]);
});

test("case does not let a bridge command slip past", () => {
	const { seen, post } = rig();

	post("!PAIR ABC123XYZ");

	assert.deepEqual(seen.commands, []);
});

test("plain chat is still relayed", () => {
	const { seen, post } = rig();

	post("hello team");

	assert.deepEqual(seen.relayed, ["hello team"]);
	assert.deepEqual(seen.commands, []);
});
