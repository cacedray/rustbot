const express = require("express");
const { makeLog } = require("../../util/log.js");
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
	router.get("/botByChannel", (req, res) => {
		const bot = botManager.getBotByChannel(req.query.channelId);
		res.json(bot ? { botId: bot.botId, serverName: bot.serverName } : null);
	});

	// A "!command" typed in a bound channel. Fire-and-forget by design: the
	// answer arrives in team chat and mirrors back to Discord on its own path,
	// so there is nothing to return and nothing to wait for.
	router.post("/command", (req, res) => {
		const { channelId, command, sender } = req.body || {};
		if (!channelId || !command) return res.status(400).json({ error: "channelId and command required" });
		// The bound bot has no live socket: the channel was told (throttled), and
		// the bridge gets a clean 409 rather than a handler throwing into a 500.
		if (botManager.handleDiscordCommand(channelId, command, sender) === "not_connected") {
			return res.status(409).json({ ok: false, error: "bot not connected" });
		}
		res.json({ ok: true });
	});

	// Plain (non-command) Discord chat relayed into the team's in-game chat.
	router.post("/chat", (req, res) => {
		const { channelId, sender, text } = req.body || {};
		if (!channelId || !text) return res.status(400).json({ error: "channelId and text required" });
		if (botManager.relayDiscordChat(channelId, sender, text) === "not_connected") {
			return res.status(409).json({ ok: false, error: "bot not connected" });
		}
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
