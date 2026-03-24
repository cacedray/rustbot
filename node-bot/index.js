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

const client = new Client({
	intents: [
		GatewayIntentBits.Guilds,
		GatewayIntentBits.GuildMessages,
		GatewayIntentBits.MessageContent,
	],
});

const bot = new DiscordBot(client, process.env.DISCORD_TOKEN, botManager);

bot.startup();

/*process.on("unhandledRejection", (reason, promise) => {
	console.error(
		"Unhandled Rejection at:",
		typeof promise,
		"reason:",
		typeof reason,
	);
});

process.on("uncaughtException", (err) => {
	console.error("Uncaught Exception thrown:", err);
});*/
