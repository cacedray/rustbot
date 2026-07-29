// dotenv FIRST, before anything reads process.env. This used to be the very
// first line of DiscordBot.js and was the only such call in the repo, so it also
// loaded .env for the whole connector as a side effect of requiring Discord.
// Both processes now load it explicitly.
require("dotenv").config();

const express = require("express");
const { Client, GatewayIntentBits } = require("discord.js");
const DiscordBot = require("./DiscordBot.js");
const RemoteBotManager = require("./remoteBotManager.js");
const consoleBuffer = require("../util/consoleBuffer.js");
const { makeLog } = require("../util/log.js");
const { requireControlKey, matches, HEADER } = require("../util/controlKey.js");

consoleBuffer.install();
const log = makeLog("discord").child("bridge");

// The Discord gateway process.
//
// It exists because a Discord client is a SINGLETON per bot token in a way
// nothing else here is: two clients on one token receive every message twice
// (so every !command runs twice — a doubled `!t door` is a real toggle-toggle),
// and both call client.application.commands.set(), which replaces the whole
// global command set and makes two processes fight over it.
//
// Inside node-bot that made the Discord session hostage to the bot runtime:
// every redeploy and every fatal uncaughtException tore down the gateway,
// re-registered the global slash commands and lost the pinned status-panel
// cache. Out here it survives all of that, and node-bot no longer carries
// discord.js in the process with the known memory growth.
//
// It is deliberately NOT a second bot registry. It holds no bot state at all —
// every question goes to the connector over the control-key surface (see
// remoteBotManager.js), which is the only process that knows which bot is bound
// to which channel.
const PORT = Number(process.env.DISCORD_BRIDGE_PORT || 2277);
const NODE_URL = process.env.BOT_REST_URL || "http://rustplusapp:2266";
const TOKEN = process.env.DISCORD_TOKEN;

const controlKey = requireControlKey();

if (!TOKEN) {
	// Not an error: the dev stack runs this service with no token on purpose so
	// it can never open a second gateway session on production's token. Serve the
	// HTTP side anyway so the connector's posts get a clean answer instead of
	// connection-refused noise every time a bot says something.
	log.info("DISCORD_TOKEN unset — gateway disabled, HTTP surface only");
}

const botManager = new RemoteBotManager(NODE_URL, controlKey);
let bot = null;

if (TOKEN) {
	const client = new Client({
		intents: [
			GatewayIntentBits.Guilds,
			GatewayIntentBits.GuildMessages,
			GatewayIntentBits.MessageContent,
		],
	});
	bot = new DiscordBot(client, TOKEN, botManager);
	bot.startup();
}

const app = express();
app.use(express.json({ limit: "256kb" }));

// Liveness, before the auth gate, matching the connector's /healthz contract.
app.get("/healthz", (req, res) => {
	res.json({
		ok: true,
		uptimeSec: Math.round(process.uptime()),
		gateway: !!TOKEN,
		ready: !!(bot && bot.client && bot.client.isReady && bot.client.isReady()),
	});
});

app.use((req, res, next) => {
	if (matches(req.get(HEADER), controlKey)) return next();
	log.warn(`rejected unauthenticated ${req.method} ${req.originalUrl} from ${req.ip}`);
	res.status(401).json({ error: "control key required" });
});

// Everything below is the connector talking to Discord. Both answer 202 as soon
// as the send is handed to discord.js: the connector's queue owns ordering, and
// making it wait on Discord's API would put the bot's chat path behind someone
// else's rate limit.
app.post("/discord/send", (req, res) => {
	const { channelId, text } = req.body || {};
	if (!channelId || !text) return res.status(400).json({ error: "channelId and text required" });
	if (!bot) return res.status(503).json({ error: "gateway disabled" });
	bot.sendMessageToBoundChannel(channelId, text);
	res.status(202).json({ ok: true });
});

app.post("/discord/panel", (req, res) => {
	const { channelId, embed } = req.body || {};
	if (!channelId || !embed) return res.status(400).json({ error: "channelId and embed required" });
	if (!bot) return res.status(503).json({ error: "gateway disabled" });
	// buildStatusEmbed already returns a plain APIEmbed, so it crosses the process
	// boundary as ordinary JSON with nothing to reconstruct.
	bot.updateStatusPanel(channelId, embed);
	res.status(202).json({ ok: true });
});

app.get("/console", (req, res) => {
	try {
		res.json(consoleBuffer.snapshot(req.query.lines));
	} catch {
		res.status(500).json({ error: "console snapshot failed" });
	}
});

const server = app.listen(PORT, () => log.info(`bridge listening on ${PORT}, node at ${NODE_URL}`));

// Same shutdown contract as the connector: SIGTERM from `docker stop` should
// close the gateway cleanly rather than have the container killed 10s later.
const shutdown = (sig) => {
	log.info(`${sig} received, shutting down`);
	server.close();
	if (bot && bot.client) {
		try {
			bot.client.destroy();
		} catch {
			/* already gone */
		}
	}
	setTimeout(() => process.exit(0), 500).unref();
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
