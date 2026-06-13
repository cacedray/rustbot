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
			case "pairAccount":
				this.pairAccount(message, subcommand);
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
				console.log("Error sending message:", err);
			});
	}

	// !pair <token> — secure pairing: the user generates a one-time token on the dashboard
	// and pastes it here; the backend links this Discord id to that token's account and
	// invalidates the token (replays fail). Preferred over !pairAccount.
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

	pairAccount(message, username) {
		this.botManager.rest
			.pairAccount(message.author.id, username)
			.then((data) => {
				const backendResponse =
					typeof data === "string" ? data : JSON.stringify(data);
				this.sendMessage(
					`Account linked successfully: ${backendResponse}`,
					message,
				);
			})
			.catch((err) => {
				console.log("pairAccount failed:", err);
				this.sendMessage(
					"Could not link account. Please try again in a moment.",
					message,
				);
			});
	}

	bind(message, servername) {
		// One server per channel. If this channel already mirrors a server,
		// don't silently steal it — offer the two ways out instead.
		const current = this.botManager.getBotByChannel(message.channelId);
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

	switch(message, servername) {
		this.resolveAndBind(message, servername, true);
	}

	resolveAndBind(message, servername, isSwitch) {
		this.botManager.rest
			.getBotIdByServerNameAndDiscordId(servername, message.author.id)
			.then((botId) => {
				// Backend returns 200 with an empty body when your account is paired
				// but owns no server by that name — distinguish that from a real bind.
				if (!botId) {
					this.sendMessage(
						`No server named "${servername}" on your account. Make sure you ran !pairAccount and that you own (or are allowed on) that server.`,
						message,
					);
					return;
				}
				if (!this.botManager.bindChannelToBot(botId, message.channelId)) {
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
				console.log("bind failed:", err);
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
