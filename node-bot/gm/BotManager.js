const RustPlusBot = require('../rustplus/RustPlusBot.js')
const DiscordBot = require('../discord/DiscordBot.js')
const Config = require('./Config.js')
const { Client, GatewayIntentBits } = require('discord.js');


const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent]});


class BotManager {
    constructor() {
        this.config = new Config()
        

        //var discordBot = new DiscordBot(client, process.env.DISCORD_BOT_TOKEN, process.env.DISCORD_BOT_ID)
        //discordBot.startup()
    }

    rustStartup(value) {
        var values = value.split(' ')
        this.config.saveAuth(values)
        this.rustplusbot = new RustPlusBot(values[0], values[1], values[2], values[3])
    }
    
    restart() {
        var values = this.config.getAuth()
        console.log(values)   
        this.rustplusbot = new RustPlusBot(values[0], values[1], values[2], values[3])
    }

    refresh() {
        this.rustplusbot.refreshMapMarkers()
    }
}

module.exports = BotManager