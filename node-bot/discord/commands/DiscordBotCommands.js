const SetupCommands = require("./SetupCommands.js")

class DiscordBotCommands {
    constructor(client, channel) {
        this.commandMap = new Map();
        this.commandMap.set("setup", new SetupCommands(client, channel))
    }

    map() {
        return this.commandMap
    }
}

module.exports = DiscordBotCommands