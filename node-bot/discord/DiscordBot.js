require("dotenv").config();
const DiscordBotCommands = require("./commands/DiscordBotCommands.js");

class DiscordBot {
	constructor(client, token, botManager) {
		this.client = client;
		this.token = token;
		this.botManager = botManager;
		this.rest = this.botManager.rest;
		this.botManager.setDiscord(this);
	}

	startup() {
		this.client.login(this.token);
		this.client.on("ready", () => {
			this.botCommands = new DiscordBotCommands(this.client, this.botManager);
			this.listenToMessages();
		});
	}

	listenToMessages() {
		this.client.on("messageCreate", (message) => {
			console.log("Message received:", message.content);
			if (message.author.bot) return; // ignore our own + other bots

			// Plain chat (no leading "!") → relay into the bound bot's team chat so
			// Discord users can talk to the in-game team. No-op on unbound channels.
			if (!message.content.startsWith("!")) {
				if (!message.content.trim()) return; // attachments/embeds, nothing to say
				this.botManager.relayDiscordChat(
					message.channelId,
					message.author.username,
					message.content,
				);
				return;
			}

			console.log("Processing command:", message.content);
			const args = message.content.slice(1).trim().split(/ +/);

			// Discord admin commands (pairAccount / bind / switch / test)
			this.botCommands.execute(args, message);

			// In-game commands (!pop, !heli, !track, !toggle, ...) run against the
			// bot bound to this channel; no-ops if the channel isn't bound.
			this.botManager.handleDiscordCommand(
				message.channelId,
				message.content,
				message.author.username,
			);
		});
	}

	sendMessageToBoundChannel(channelId, message) {
		this.client.channels
			.fetch(channelId)
			.then((channel) => {
				channel.send(message);
			})
			.catch((err) => {
				console.log("Error sending message to bound channel:", err);
			});
	}
}

module.exports = DiscordBot;
