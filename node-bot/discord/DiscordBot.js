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
			console.log("Discord bot has started.");
			this.botCommands = new DiscordBotCommands(this.client, this.botManager);
			this.listenToMessages();
		});
	}

	checkForChannel() {
		const channelName = "rustplusbot";
		const guild = this.client.guilds.cache.first();

		this.channel = guild.channels.cache.find(
			(ch) =>
				ch.name.toLowerCase() === channelName.toLowerCase() && ch.type === 0,
		);

		if (this.channel === undefined) {
			this.createChannel(guild, channelName);
		}
	}

	createChannel(guild, channelName) {
		try {
			this.channel = guild.channels.create({
				name: channelName,
				type: 0,
				reason: "The bots channels wasnt created yet",
			});
			console.log("Bot channel created.");
		} catch {
			console.log("Error creating bot channel!");
		}
	}

	listenToMessages() {
		this.client.on("messageCreate", (message) => {
			console.log("Message received:", message.content);
			if (!message.content.startsWith("!") || message.author.bot) return;

			console.log("Processing command:", message.content);
			const args = message.content.slice(1).trim().split(/ +/);

			this.botCommands.execute(args, message);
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
