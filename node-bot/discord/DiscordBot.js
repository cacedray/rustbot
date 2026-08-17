require("dotenv").config();
const DiscordBotCommands = require("./commands/DiscordBotCommands.js");
const { makeLog } = require("../util/log.js");
const log = makeLog("discord");
const {
	toApplicationCommands,
	buildInGameCommand,
} = require("./slashCommands.js");
const { FOOTER_TAG } = require("../rustplus/statusPanel.js");

class DiscordBot {
	constructor(client, token, botManager) {
		this.client = client;
		this.token = token;
		this.botManager = botManager;
		this.rest = this.botManager.rest;
		// channelId -> the live status panel's message id, so we edit one message instead
		// of reposting. Re-discovered from the channel's pinned messages after a restart.
		this.statusMessages = new Map();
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
				log.info(`Registered ${commands.length} Discord slash commands`),
			)
			.catch((err) =>
				log.info("Failed to register slash commands:", err.message),
			);
	}

	// A slash command runs the exact same path as its `!` twin: build "!name <arg>" and
	// dispatch it against the bot bound to this channel. The result posts back through
	// the existing team-chat → Discord mirror, so we just ack the interaction.
	listenToInteractions() {
		this.client.on("interactionCreate", async (interaction) => {
			if (!interaction.isChatInputCommand()) return;

			// await: the manager is remote since the Discord split, so this is a
			// promise now. Without it every channel would look bound (a promise is
			// truthy) and every slash command would dispatch into nowhere.
			const bot = await this.botManager.getBotByChannel(interaction.channelId);
			if (!bot) {
				interaction
					.reply({
						content:
							"This channel isn't linked to a Rust server. Bind it first with `!bind <serverName>`.",
						ephemeral: true,
					})
					.catch((err) => log.info("interaction reply failed:", err.message));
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
				// The author's Discord id: ordinary commands ignore it, the grant
				// commands (!trust, !auth, ...) check it against the owner's /
				// officers' linked accounts.
				interaction.user.id,
			);

			interaction
				.reply({
					content: `Running \`${command}\` — the result posts in this channel.`,
					ephemeral: true,
				})
				.catch((err) => log.info("interaction reply failed:", err.message));
		});
	}

	// Commands that are the BRIDGE's own, not the game's. They are handled by
	// botCommands.execute and have nothing to run in game, so forwarding them to
	// the connector only put their arguments — including the one-time pairing
	// token — into another tenant's chat transcript.
	static BRIDGE_ONLY = new Set(["!pair", "!pairaccount", "!bind", "!switch", "!test"]);

	listenToMessages() {
		this.client.on("messageCreate", (message) => {
			if (message.author.bot) return; // ignore our own + other bots
			// Message CONTENT is deliberately not logged: `!pair <token>` is a
			// live one-time credential, and this ran at info level on every
			// message in every bound channel.
			log.debug(`message in ${message.channelId} from ${message.author.id}`);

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

			const args = message.content.slice(1).trim().split(/ +/);
			const verb = `!${(args[0] || "").toLowerCase()}`;
			log.info(`processing ${verb} in ${message.channelId}`);

			// Discord admin commands (pair / bind / switch / test)
			this.botCommands.execute(args, message);

			// Bridge-only commands stop here. `!pair <token>` used to be forwarded
			// as well, so a one-time pairing token was written verbatim into the
			// chat transcript of whichever bot happened to be bound to that
			// channel — visible to that bot's owner in the admin panel and
			// streamed live to their dashboard, which is not necessarily the
			// person who typed it.
			if (DiscordBot.BRIDGE_ONLY.has(verb)) return;

			// In-game commands (!pop, !track, !toggle, ...) run against the
			// bot bound to this channel; no-ops if the channel isn't bound.
			this.botManager.handleDiscordCommand(
				message.channelId,
				message.content,
				message.author.username,
				// See the interaction path: the id feeds the grant-command gate.
				message.author.id,
			);
		});
	}

	// Post/refresh the live status panel: edit the existing pinned embed if we have one
	// (cached, or re-discovered among the channel's pinned messages by its footer tag),
	// otherwise send a fresh embed and pin it. All failures are swallowed so a missing
	// permission or deleted message can't crash the refresh loop.
	async updateStatusPanel(channelId, embed) {
		if (!channelId) return;
		try {
			const channel = await this.client.channels.fetch(channelId);
			if (!channel) return;

			const cachedId = this.statusMessages.get(channelId);
			if (cachedId) {
				try {
					const msg = await channel.messages.fetch(cachedId);
					await msg.edit({ embeds: [embed] });
					return;
				} catch {
					this.statusMessages.delete(channelId); // stale id; fall through to rebuild
				}
			}

			// Reuse an existing pinned panel (survives node-bot restarts).
			let existing = null;
			try {
				const pinned = await channel.messages.fetchPinned();
				existing = pinned.find(
					(m) =>
						m.author &&
						this.client.user &&
						m.author.id === this.client.user.id &&
						m.embeds &&
						m.embeds[0] &&
						m.embeds[0].footer &&
						m.embeds[0].footer.text === FOOTER_TAG,
				);
			} catch {
				/* can't read pins (perms) — just post a fresh one */
			}

			if (existing) {
				await existing.edit({ embeds: [embed] });
				this.statusMessages.set(channelId, existing.id);
				return;
			}

			const msg = await channel.send({ embeds: [embed] });
			this.statusMessages.set(channelId, msg.id);
			msg.pin().catch((err) =>
				log.info("Could not pin status panel (need Manage Messages?):", err.message),
			);
		} catch (err) {
			log.info("updateStatusPanel failed:", err.message);
		}
	}

	sendMessageToBoundChannel(channelId, message) {
		this.client.channels
			.fetch(channelId)
			.then((channel) => {
				// Nothing that arrives from outside may ping a guild. This channel
				// carries in-game team chat and Smart Alarm titles, and an alarm
				// title comes from FCM — set in the Rust+ app by whoever paired the
				// alarm — so "@everyone" as an alarm name would mention a whole
				// Discord every time a raid alert fired. Team chat is the same
				// surface: any player in the team types into it.
				channel.send({ content: message, allowedMentions: { parse: [] } });
			})
			.catch((err) => {
				log.info("Error sending message to bound channel:", err);
			});
	}
}

module.exports = DiscordBot;
