// Admin chat-log capture: BotManager.logChat guards, the discord-row entry
// points (relayDiscordChat / handleDiscordCommand), and the handleTeamMessage
// round-trip (player rows logged, echoes not — they're logged at send time).
const test = require("node:test");
const assert = require("node:assert");

const BotManager = require("./BotManager.js");
const RustCommandHandler = require("../rustplus/RustCommandHandler.js");
const { RecentMessages } = require("../rustplus/recentMessages.js");

function makeManagerWithCaptures() {
	const manager = new BotManager();
	const rows = [];
	manager.setRest({ logChat: (botId, entry) => rows.push([botId, entry]) });
	return { manager, rows };
}

test("logChat without a rest client is a silent no-op", () => {
	const manager = new BotManager();
	assert.doesNotThrow(() =>
		manager.logChat("bot-1", { kind: "bot", message: "hi" }),
	);
});

test("logChat without a botId logs nothing", () => {
	const { manager, rows } = makeManagerWithCaptures();
	manager.logChat(undefined, { kind: "bot", message: "hi" });
	assert.equal(rows.length, 0);
});

test("relayDiscordChat logs a discord row only for bound channels", () => {
	const { manager, rows } = makeManagerWithCaptures();
	const relayed = [];
	manager.runningServers["bot-1"] = {
		botId: "bot-1",
		discordChannel: "chan-1",
		rustplus: { websocket: {}, isConnected: () => true }, // connected
		relayChatToGame: (user, text) => relayed.push([user, text]),
	};

	manager.relayDiscordChat("chan-1", "Nils", "hello team");
	assert.deepEqual(rows, [
		[
			"bot-1",
			{ kind: "discord", sender: "Nils", steamId: null, message: "hello team" },
		],
	]);
	assert.deepEqual(relayed, [["Nils", "hello team"]]);

	manager.relayDiscordChat("unbound-chan", "Nils", "into the void");
	assert.equal(rows.length, 1);
	assert.equal(relayed.length, 1);
});

test("handleDiscordCommand logs the typed command as a discord row", () => {
	const { manager, rows } = makeManagerWithCaptures();
	const dispatched = [];
	manager.runningServers["bot-1"] = {
		botId: "bot-1",
		discordChannel: "chan-1",
		rustplus: { websocket: {}, isConnected: () => true }, // connected
		RustCommandHandler: {
			dispatch: (msg, sender) => dispatched.push([msg, sender]),
		},
	};

	manager.handleDiscordCommand("chan-1", "!pop", "Nils");
	assert.deepEqual(rows, [
		["bot-1", { kind: "discord", sender: "Nils", steamId: null, message: "!pop" }],
	]);
	assert.deepEqual(dispatched, [["!pop", "Nils"]]);
});

// Minimal rustBot stand-in for handleTeamMessage: real echo buffers, fake sockets.
function makeTeamMessageRig(discordChannel) {
	const { manager, rows } = makeManagerWithCaptures();
	const mirrored = [];
	manager.discord = {
		sendMessageToBoundChannel: (ch, msg) => mirrored.push([ch, msg]),
	};
	const rustBot = {
		botId: "bot-1",
		playerId: "76500000000000000",
		log: { info() {}, warn() {}, error() {} },
		relaySends: new RecentMessages(20),
		botSends: new RecentMessages(50),
		consumeRelayedEcho(content) {
			return this.relaySends.consume(content);
		},
		consumeBotEcho(content) {
			return this.botSends.consume(content);
		},
		trackPlayer() {},
	};
	const handler = new RustCommandHandler({}, rustBot, manager);
	const incoming = (steamId, name, message) =>
		handler.handleTeamMessage(
			{ broadcast: { teamMessage: { message: { steamId, name, message } } } },
			discordChannel,
		);
	return { rows, mirrored, rustBot, incoming };
}

test("a player line logs a player row and mirrors with the name prefix", () => {
	const { rows, mirrored, incoming } = makeTeamMessageRig("chan-1");
	incoming("76512345678901234", "Marlo", "anyone got scrap?");
	assert.deepEqual(rows, [
		[
			"bot-1",
			{
				kind: "player",
				sender: "Marlo",
				steamId: "76512345678901234",
				message: "anyone got scrap?",
			},
		],
	]);
	assert.deepEqual(mirrored, [["chan-1", "Marlo: anyone got scrap?"]]);
});

test("a bot echo mirrors plain and is NOT logged again", () => {
	const { rows, mirrored, rustBot, incoming } = makeTeamMessageRig("chan-1");
	rustBot.botSends.remember("Time: 12:00");
	incoming(rustBot.playerId, "Owner", "Time: 12:00");
	assert.equal(rows.length, 0);
	assert.deepEqual(mirrored, [["chan-1", "Time: 12:00"]]);
});

test("a relay echo is neither mirrored nor logged", () => {
	const { rows, mirrored, rustBot, incoming } = makeTeamMessageRig("chan-1");
	rustBot.relaySends.remember("Nils: hello team");
	incoming(rustBot.playerId, "Owner", "Nils: hello team");
	assert.equal(rows.length, 0);
	assert.equal(mirrored.length, 0);
});

test("an unbound bot still logs player rows and classifies its own echoes", () => {
	const { rows, mirrored, rustBot, incoming } = makeTeamMessageRig(null);
	rustBot.botSends.remember("Time: 12:00");
	incoming(rustBot.playerId, "Owner", "Time: 12:00"); // bot echo -> consumed, no row
	incoming("76512345678901234", "Marlo", "hi"); // player -> row
	assert.equal(mirrored.length, 0);
	assert.deepEqual(rows, [
		[
			"bot-1",
			{
				kind: "player",
				sender: "Marlo",
				steamId: "76512345678901234",
				message: "hi",
			},
		],
	]);
});
