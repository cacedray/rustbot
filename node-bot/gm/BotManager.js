const RustPlusBot = require('../rustplus/RustPlusBot.js')
const DiscordBot = require('../discord/DiscordBot.js')
const Config = require('./Config.js')
const { Client, GatewayIntentBits } = require('discord.js');


const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent]});


class BotManager {

    runningServers = {}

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

    newServer(key, value) {
        var values = value.split(' ')
        this.config.saveServer(key, values)
    }

    startServer(key) {
        var values = this.config.getServer(key)
        if (values) {
            this.runningServers[key] = new RustPlusBot(values[0], values[1], values[2], values[3])    
        } else {
            console.log("No server saved with name " + key)
        }

    }

    stopServer(key) {
        if (this.runningServers[key]) {
            this.runningServers[key].stop();
            this.runningServers[key] = null
        } else {
            console.log("Cant stop unknowen server: " + key)
        }
    }
}

module.exports = BotManager