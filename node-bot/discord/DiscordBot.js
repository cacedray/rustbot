require("dotenv").config();
const DiscordBotCommands = require("./commands/DiscordBotCommands.js");
const {
	toApplicationCommands,
	buildInGameCommand,
} = require("./slashCommands.js");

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
			this.registerSlashCommands();
			this.listenToInteractions();
		});
	}

	// Register the slash commands (mirrors of the `!` commands) globally on boot.
	// Idempotent: .set() replaces the whole command set each time.
	registerSlashCommands() {
		const commands = toApplicationCommands();
		this.client.application.commands
			.set(commands)
			.then(() =>
				console.log(`Registered ${commands.length} Discord slash commands`),
			)
			.catch((err) =>
				console.log("Failed to register slash commands:", err.message),
			);
	}

	// A slash command runs the exact same path as its `!` twin: build "!name <arg>" and
	// dispatch it against the bot bound to this channel. The result posts back through
	// the existing team-chat → Discord mirror, so we just ack the interaction.
	listenToInteractions() {
		this.client.on("interactionCreate", (interaction) => {
			if (!interaction.isChatInputCommand()) return;

			const bot = this.botManager.getBotByChannel(interaction.channelId);
			if (!bot) {
				interaction
					.reply({
						content:
							"This channel isn't linked to a Rust server. Bind it first with `!bind <serverName>`.",
						ephemeral: true,
					})
					.catch((err) => console.log("interaction reply failed:", err.message));
				return;
			}

			const argValue = interaction.options.data.length
				? interaction.options.data[0].value
				: null;
			const command = buildInGameCommand(interaction.commandName, argValue);

			this.botManager.handleDiscordCommand(
				interaction.channelId,
				command,
				interaction.user.username,
			);

			interaction
				.reply({
					content: `Running \`${command}\` — the result posts in this channel.`,
					ephemeral: true,
				})
				.catch((err) => console.log("interaction reply failed:", err.message));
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
