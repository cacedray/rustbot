// `log` was used in two catch blocks below without ever being required. Both sit
// inside .catch handlers, so a send failure threw ReferenceError from within the
// rejection path — and unhandled rejections are fatal in this process. It never
// fired only because those sends do not normally fail.
const { PermissionFlagsBits } = require("discord.js");
const { makeLog } = require("../../util/log.js");
const log = makeLog("discord").child("commands");

// Roles on the bot a channel ALREADY mirrors that may `!switch` it away
// without Manage Channels. Owner and officer are the two standing roles the
// grant commands trust (rustplus/commandAuth.js); the connector reports them
// as `callerRole` on /discord/botByChannel when asked about a Discord id.
const REBIND_ROLES = new Set(["owner", "officer"]);

class DiscordBotCommands {
	constructor(client, botManager) {
		this.client = client;
		this.botManager = botManager;
	}

	execute(args, message) {
		if (args.length >= 1) {
			this.handleCommand(args, message);
		}
	}

	handleCommand(args, message) {
		const command = args[0];
		const subcommand = args[1];

		switch (command) {
			// Removed: !pairAccount linked any Discord id to any username with no
			// proof of ownership, so anyone could bind themselves to another
			// person's account and drive their bots. Point people at !pair.
			case "pairAccount":
				this.sendMessage(
					"`!pairAccount` has been removed — it could link your Discord to someone else's account.\n" +
						"Use `!pair <token>` instead: generate a one-time token in the dashboard under User Settings.",
					message,
				);
				break;
			case "pair":
				this.pair(message, subcommand);
				break;
			case "test":
				this.test(message);
				break;
			case "bind":
				this.bind(message, message.content.slice("!bind ".length).trim());
				break;
			case "switch":
				this.switch(message, message.content.slice("!switch ".length).trim());
				break;
			default:
				break;
		}
	}

	test(message) {
		this.sendMessage("RustPlusBot now connected!", message);
	}

	sendMessage(content, message) {
		const channel = this.client.channels.fetch(message.channelId);
		channel
			.then((ch) => {
				ch.send(content);
			})
			.catch((err) => {
				log.info("Error sending message:", err);
			});
	}

	// !pair <token> — the only pairing path: the user generates a one-time token on the
	// dashboard and pastes it here; the backend links this Discord id to that token's
	// account and invalidates the token (replays fail). Possession of the token is the
	// proof of ownership that !pairAccount never had.
	pair(message, token) {
		if (!token) {
			this.sendMessage(
				"Usage: `!pair <token>` — generate a pairing token in the dashboard (User Settings).",
				message,
			);
			return;
		}
		this.botManager.rest
			.pairWithToken(token, message.author.id)
			.then((data) => {
				const username = typeof data === "string" ? data : JSON.stringify(data);
				this.sendMessage(`Account linked successfully: ${username}`, message);
			})
			.catch(() => {
				this.sendMessage(
					"Invalid or expired token. Generate a fresh one in the dashboard and try again.",
					message,
				);
			});
	}

	async bind(message, servername) {
		// One server per channel. If this channel already mirrors a server,
		// don't silently steal it — offer the two ways out instead.
		// await: remote since the Discord split; an un-awaited promise is truthy,
		// which would make EVERY channel look already-linked.
		const current = await this.botManager.getBotByChannel(message.channelId);
		if (current) {
			this.sendMessage(
				`This channel is already linked to "${current.serverName}".\n` +
					`• Switch it to "${servername}" here: type \`!switch ${servername}\`\n` +
					`• Keep both: open a new Discord channel and run \`!bind ${servername}\` there.`,
				message,
			);
			return;
		}
		this.resolveAndBind(message, servername, false);
	}

	async switch(message, servername) {
		// Who holds this channel now, and what is the person typing to them?
		// A team that changes server wants its channel to follow, and the
		// people who may move it without Manage Channels are exactly the ones
		// the bound bot's owner already trusts with that bot: the owner and
		// their officers. Nobody can vouch for an unbound channel, so a plain
		// !switch there is gated like !bind.
		const incumbent = await this.botManager.getBotByChannel(message.channelId, message.author.id);
		this.resolveAndBind(message, servername, true, incumbent);
	}

	// Binding decides where a team's raid alerts go AND whose in-game team chat
	// this channel's messages are typed into. Owning the named SERVER was the
	// only thing ever checked, so anyone who could post in a guild channel could
	// point it at their own bot with !switch: the incumbent's binding is nulled
	// in Mongo (so it does not come back on restart), the owner's alerts stop
	// with no notice, and every message anyone types in that channel is relayed
	// live into the attacker's Rust team chat. Only the name of the attacker's
	// OWN server was needed.
	//
	// So the channel is authorized too. Manage Channels is the permission
	// Discord itself means by "may configure this channel"; a DM has nobody
	// else in it to protect. The one carve-out is in resolveAndBind: the owner
	// or an officer of the bot the channel currently mirrors may !switch it
	// (REBIND_ROLES), because moving your own team's binding needs no Discord
	// permission to be safe. A stranger has neither role, so the attack above
	// stays closed.
	canBindHere(message) {
		if (!message.guild) return true;
		const member = message.member;
		if (!member || typeof member.permissionsIn !== "function") return false;
		try {
			return member.permissionsIn(message.channel).has(PermissionFlagsBits.ManageChannels);
		} catch (err) {
			// An uncached channel or a partial member: refuse rather than guess.
			log.info("permission check failed, refusing bind:", err.message);
			return false;
		}
	}

	// `incumbent` is the bot this channel mirrors right now, carrying the
	// caller's role on it (`callerRole`), or null. Only !switch supplies it.
	resolveAndBind(message, servername, isSwitch, incumbent = null) {
		const vouched = !!incumbent && REBIND_ROLES.has(incumbent.callerRole);
		if (!vouched && !this.canBindHere(message)) {
			this.sendMessage(
				"You need the **Manage Channels** permission in this channel to bind a Rust server to it.\n" +
					"Ask a server moderator to run this, or bind a channel you manage." +
					(incumbent
						? `\nThe owner of "${incumbent.serverName}", or one of their officers, can also \`!switch\` this channel.`
						: ""),
				message,
			);
			return;
		}
		this.botManager.rest
			.getBotIdByServerNameAndDiscordId(servername, message.author.id)
			.then(async (botId) => {
				// Backend returns 200 with an empty body when your account is paired
				// but owns no server by that name — distinguish that from a real bind.
				if (!botId) {
					this.sendMessage(
						`No server named "${servername}" on your account. Make sure you ran !pair <token> and that you own (or are allowed on) that server.`,
						message,
					);
					return;
				}
				// await for the same reason as above: this returns a promise now,
				// and `if (!promise)` is never true — every bind would report
				// success even for a stopped bot.
				if (!(await this.botManager.bindChannelToBot(botId, message.channelId))) {
					this.sendMessage(
						`"${servername}" isn't running right now — start the bot, then try again.`,
						message,
					);
					return;
				}
				this.sendMessage(
					isSwitch
						? `From here on, this channel is bound to "${servername}".`
						: `Channel bound to "${servername}".`,
					message,
				);
			})
			.catch((err) => {
				log.info("bind failed:", err);
				this.sendMessage(
					"Could not bind to server. Please try again in a moment.",
					message,
				);
			});
	}
}

/*
	Discord !connect "discordConnectToken" for now querrying user name and adding token gen after

	Backend: saves the discord user in the ConnectedUser (maybe the GuildID too, if needed to know the discord server)

	Discord: !bind "ServerName or ServerIP"
	Backend: finds the fitting botID (Maybe active Discord sessions list needed for app restarts)



*/

module.exports = DiscordBotCommands;
