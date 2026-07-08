const FCMListener = require("./fcm/FCMListener.js");
const BotManager = require("./gm/BotManager.js");
const RestHandler = require("./rest/RestHandler.js");
const StatusSocket = require("./wss/StatusSocket.js");
const { makeLog } = require("./util/log.js");

const { Client, GatewayIntentBits } = require("discord.js");
const DiscordBot = require("./discord/DiscordBot.js");

const log = makeLog("app");

// Wiring: BotManager is the registry everything else attaches itself to.
// (The old stdin CLI was removed — it called BotManager methods that no longer
// exist and containers have no interactive stdin anyway.)
const botManager = new BotManager();
const rest = new RestHandler(botManager);
const wss = new StatusSocket(botManager);
const fcm = new FCMListener(botManager);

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
	log.info("Discord disabled: no DISCORD_TOKEN set");
}

process.on("unhandledRejection", (reason) => {
	// Log the actual reason — "typeof reason" hid a fleet of real errors (e.g. sends
	// on torn-down sockets) behind "reason: object" for weeks.
	log.error(
		"unhandled rejection:",
		reason instanceof Error ? reason.stack : require("util").inspect(reason, { depth: 3 }),
	);
});

process.on("uncaughtException", (err) => {
	log.error("uncaught exception:", err);
});

// Graceful shutdown: docker stop / redeploy sends SIGTERM (the dockerfile execs
// node as PID 1 so it actually arrives). Closing every Rust+ socket cleanly
// keeps the game servers from holding zombie sessions into the next start.
let shuttingDown = false;
function shutdown(signal) {
	if (shuttingDown) return;
	shuttingDown = true;
	log.info(`${signal} received - shutting down`);
	try {
		botManager.shutdown();
	} catch (err) {
		log.error("shutdown error:", err.message);
	}
	// Timers/sockets are closed; exit explicitly so nothing keeps the loop alive.
	process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
