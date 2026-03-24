class DiscordBotCommands {
	constructor(client) {
		this.client = client;
	}

	execute(args, message) {
		if (args.length >= 1) {
			this.handleCommand(args, message);
		}
	}

	handleCommand(args, message) {
		const command = args[0];

		switch (command) {
			case "bot":
				this.newBot(args);
				break;
			case "test":
				this.test(message);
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
}

module.exports = DiscordBotCommands;
