const RustPlusBot = require('../rustplus/RustPlusBot.js')
const DiscordBot = require('../discord/DiscordBot.js')
const Config = require('./Config.js')
const { Client, GatewayIntentBits } = require('discord.js');


const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent]});


class BotManager {
    constructor() {
        const config = new Config()
        

        var discordBot = new DiscordBot(client, process.env.DISCORD_BOT_TOKEN, process.env.DISCORD_BOT_ID)
        discordBot.startup()
    }
}

module.exports = BotManager