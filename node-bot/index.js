const FCMListener = require("./fcm/FCMListener.js");
const BotManager = require("./gm/BotManager.js");
const CLIHandler = require("./gm/CLIHandler.js");
const RestHandler = require("./rest/RestHandler.js");
const StatusSocket = require("./wss/StatusSocket.js");

const { Client, GatewayIntentBits } = require("discord.js");
const DiscordBot = require("./discord/DiscordBot.js");

/**
 * Starts the bot
 */
var botManager = new BotManager();

/**
 * Enables CLI usage
 */
var cli = new CLIHandler(botManager);

/**
 * Start REST Server
 */
var rest = new RestHandler(botManager);

/**
 * Start WebSocket
 */
var wss = new StatusSocket(botManager);

var fcm = new FCMListener(botManager);

// Discord is optional: without a token (e.g. the test stack, which must never
// share prod's token — two clients would double-handle every message) the bot
// runs game-only and BotManager's discord hooks no-op.
if (process.env.DISCORD_TOKEN) {
	const client = new Client({
		intents: [
			GatewayIntentBits.Guilds,
			GatewayIntentBits.GuildMessages,
			GatewayIntentBits.MessageContent,
		],
	});
	const bot = new DiscordBot(client, process.env.DISCORD_TOKEN, botManager);
	bot.startup();
} else {
	console.log("Discord disabled: no DISCORD_TOKEN set");
}

process.on("unhandledRejection", (reason) => {
	// Log the actual reason — "typeof reason" hid a fleet of real errors (e.g. sends
	// on torn-down sockets) behind "reason: object" for weeks.
	console.error(
		"Unhandled Rejection:",
		reason instanceof Error ? reason.stack : require("util").inspect(reason, { depth: 3 }),
	);
});

process.on("uncaughtException", (err) => {
	console.error("Uncaught Exception thrown:", err);
});
