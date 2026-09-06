const express = require("express");
const { makeLog } = require("../../util/log.js");
const { resolveRole } = require("../../rustplus/commandAuth.js");
const log = makeLog("rest").child("discord");

// The connector's side of the Discord split.
//
// Discord used to live inside this process, so these were plain method calls on
// BotManager. Now the gateway client runs in its own container (see
// discord/index.js) and reaches them over the same control-key-gated surface the
// backend uses — this router is mounted BEHIND that gate in RestHandler.
//
// Why the bridge talks to the connector directly rather than through the
// java-backend: the connector is the only process that knows which bot is bound
// to a channel (bot.discordChannel is in-memory), and it already holds an
// authenticated backend session for the two calls that need one (pair, resolve
// a server name). Routing through the backend would add a hop and a second
// service-account login to answer questions this process can answer itself.
function addDiscordRoute(botManager) {
	const router = express.Router();

	// Which bot mirrors this channel. The bridge needs it for `!bind`'s
	// "already linked to X" branch and to decide whether a slash command has
	// anywhere to go. Answers a small DTO, never the live bot object.
	//
	// With `discordId` the DTO also says what that Discord account IS to the
	// bound bot (`callerRole`: owner / officer / guest, the same gate the grant
	// commands use). `!switch` needs it: the owner of the server a channel
	// already mirrors, or one of their officers, may move the channel without
	// holding Manage Channels there (DiscordBotCommands.resolveAndBind).
	router.get("/botByChannel", (req, res) => {
		const { channelId, discordId } = req.query;
		const bot = botManager.getBotByChannel(channelId);
		if (!bot) return res.json(null);
		const dto = { botId: bot.botId, serverName: bot.serverName };
		if (discordId) dto.callerRole = resolveRole({ discordId }, bot.auth);
		res.json(dto);
	});

	// A "!command" typed in a bound channel. Fire-and-forget by design: the
	// answer arrives in team chat and mirrors back to Discord on its own path,
	// so there is nothing to return and nothing to wait for. `discordId` is the
	// author's Discord user id, checked by the grant commands only.
	router.post("/command", (req, res) => {
		const { channelId, command, sender, discordId } = req.body || {};
		if (!channelId || !command) return res.status(400).json({ error: "channelId and command required" });
		botManager.handleDiscordCommand(channelId, command, sender, discordId);
		res.json({ ok: true });
	});

	// Plain (non-command) Discord chat relayed into the team's in-game chat.
	router.post("/chat", (req, res) => {
		const { channelId, sender, text } = req.body || {};
		if (!channelId || !text) return res.status(400).json({ error: "channelId and text required" });
		botManager.relayDiscordChat(channelId, sender, text);
		res.json({ ok: true });
	});

	// Bind a channel to a bot. false (not an error) when the bot is not running —
	// the bridge renders that as "start the bot, then try again", which is a
	// normal answer rather than a failure.
	router.post("/bind", (req, res) => {
		const { botId, channelId } = req.body || {};
		if (!botId || !channelId) return res.status(400).json({ error: "botId and channelId required" });
		res.json({ ok: !!botManager.bindChannelToBot(botId, channelId) });
	});

	// The two calls that genuinely need the backend. Proxied rather than given to
	// the bridge directly so the bridge needs exactly one credential (the control
	// key) and no second service-account session.
	router.post("/pair", (req, res) => {
		const { token, discordId } = req.body || {};
		if (!token || !discordId) return res.status(400).json({ error: "token and discordId required" });
		botManager.rest
			.pairWithToken(token, discordId)
			.then((data) => res.json({ ok: true, data }))
			.catch((err) => {
				log.info(`pair failed: ${err && err.message}`);
				res.status(502).json({ ok: false });
			});
	});

	router.get("/botIdByName", (req, res) => {
		const { serverName, discordId } = req.query;
		if (!serverName || !discordId) return res.status(400).json({ error: "serverName and discordId required" });
		botManager.rest
			.getBotIdByServerNameAndDiscordId(serverName, discordId)
			.then((botId) => res.json({ botId: botId || null }))
			.catch((err) => {
				log.info(`botIdByName failed: ${err && err.message}`);
				res.status(502).json({ botId: null });
			});
	});

	return router;
}

module.exports = addDiscordRoute;
