const { test } = require("node:test");
const assert = require("node:assert/strict");
const BotManager = require("./BotManager.js");

// Posting rights in a bound channel were the only gate on this path. One relayed
// line costs up to 6 tokens against the game server's per-player bucket (3
// chunks at 2 each), so Discord's own ~5-messages-per-5s ceiling is ~30 tokens
// per 5s against a 15-token refill. The bot's team poll and marker poll already
// idle at ~44% of that bucket, and the MarkerFeed it feeds is SHARED with every
// other tenant's bot on the same game server — so one channel member could
// degrade heli, cargo and death detection for people not in that Discord.

function manager() {
	const bm = Object.create(BotManager.prototype);
	bm.discordBudgets = {};
	bm.discordThrottleNoticeAt = {};
	bm.relayed = [];
	bm.dispatched = [];
	bm.logged = [];
	bm.discordSent = [];
	const bot = {
		botId: "b1",
		// A connected bot: commands against one without a live socket answer
		// "not_connected" before any budget is spent (relayManager.test.js).
		rustplus: { websocket: {}, isConnected: () => true },
		relayChatToGame: (user, text) => bm.relayed.push([user, text]),
		RustCommandHandler: { dispatch: (cmd, sender) => bm.dispatched.push([cmd, sender]) },
	};
	bm.getBotByChannel = (channelId) => (channelId === "c1" ? bot : null);
	bm.logChat = (botId, entry) => bm.logged.push(entry);
	bm.sendMessageToBoundChannels = (channelId, message) => bm.discordSent.push(message);
	return bm;
}

test("a burst of relayed chat is cut off", () => {
	const bm = manager();

	for (let i = 0; i < 40; i++) bm.relayDiscordChat("c1", "mallory", `line ${i}`);

	assert.equal(bm.relayed.length, BotManager.DISCORD_BUDGET.capacity);
});

test("commands draw on the same budget", () => {
	const bm = manager();

	for (let i = 0; i < 20; i++) bm.handleDiscordCommand("c1", "!pop", "mallory");

	assert.equal(bm.dispatched.length, BotManager.DISCORD_BUDGET.capacity);
});

test("chat and commands cannot each get a full budget", () => {
	const bm = manager();

	for (let i = 0; i < 20; i++) bm.relayDiscordChat("c1", "mallory", `line ${i}`);
	for (let i = 0; i < 20; i++) bm.handleDiscordCommand("c1", "!pop", "mallory");

	assert.equal(bm.relayed.length + bm.dispatched.length, BotManager.DISCORD_BUDGET.capacity);
});

// The notice goes to Discord, not in-game: in-game is what is being protected,
// and a chat send there costs two more tokens.
test("the channel is told once, in Discord", () => {
	const bm = manager();

	for (let i = 0; i < 40; i++) bm.relayDiscordChat("c1", "mallory", `line ${i}`);

	assert.equal(bm.discordSent.length, 1);
	assert.match(bm.discordSent[0], /Slow down/);
});

test("a dropped line is not written to the transcript either", () => {
	const bm = manager();

	for (let i = 0; i < 40; i++) bm.relayDiscordChat("c1", "mallory", `line ${i}`);

	assert.equal(bm.logged.length, BotManager.DISCORD_BUDGET.capacity);
});

test("a very long message is truncated before it reaches the game or the log", () => {
	const bm = manager();

	bm.relayDiscordChat("c1", "mallory", "x".repeat(5000));

	assert.equal(bm.relayed[0][1].length, BotManager.MAX_RELAY_CHARS);
	assert.equal(bm.logged[0].message.length, BotManager.MAX_RELAY_CHARS);
});

// An unbound channel resolves to no bot, so it must not be able to create a
// budget entry — that is what keeps the map bounded by real bindings.
test("an unbound channel costs nothing and creates nothing", () => {
	const bm = manager();

	for (let i = 0; i < 50; i++) bm.relayDiscordChat("nope", "mallory", "hi");

	assert.equal(bm.relayed.length, 0);
	assert.deepEqual(Object.keys(bm.discordBudgets), []);
});

test("a missing text does not throw", () => {
	const bm = manager();

	assert.doesNotThrow(() => bm.relayDiscordChat("c1", "mallory", null));
	assert.equal(bm.relayed[0][1], "");
});
