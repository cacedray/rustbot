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
			case "test":
				this.test(message);
				break;
			case "bind":
				const servername = message.content.slice("!bind ".length).trim();
				this.bind(message, servername);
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
		this.botManager.rest
			.getBotIdByServerNameAndDiscordId(servername, message.author.id)
			.then((botId) => {
				const backendResponse =
					typeof botId === "string" ? botId : JSON.stringify(botId);
				this.sendMessage(`Channel being bound to ${backendResponse}`, message);
				this.botManager.bindChannelToBot(botId, message.channelId);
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
