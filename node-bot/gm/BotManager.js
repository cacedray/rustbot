const RustPlusBot = require('../rustplus/RustPlusBot.js')
const DiscordBot = require('../discord/DiscordBot.js')
const Config = require('./Config.js')
const { Client, GatewayIntentBits } = require('discord.js');


const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] });


class BotManager {

    runningServers = {}

    constructor() {
        this.config = new Config()
    }

    setServerName(botname, serverInfo) {
        if (this.config.config[botname] != null && this.config.config[botname]["name"] != serverInfo) {
            let allServers = this.config.getAllServers();
            Object.keys(allServers).forEach((key) => {
                if (typeof allServers[key] === 'object' && key === botname) {
                    allServers[key]["name"] = serverInfo
                }
            })
            this.config.saveConfig(allServers)
            this.sendStatusUpdate()
        }
    }

    setWss(wss) {
        this.wss = wss
    }

    getCurrentStatus() {
        return this.getStatus()
    }

    sendStatusUpdate() {
        this.wss.sendStatusUpdate(this.getStatus())
    }

    newServer(key, value) {
        var values = value.split(' ')
        this.config.saveServer(key, values)
    }

    addServer(body) {
        this.config.addServer(body)
        this.sendStatusUpdate()
    }

    startServer(key) {
        var server = this.config.getServer(key)
        if (server) {
            this.runningServers[key] = new RustPlusBot(key, server['ip'], server['port'], server['steamId'], server['token'], this)
            this.sendStatusUpdate()
        } else {
            console.log("No server saved with name " + key)
        }
    }

    stopServer(key) {
        if (this.runningServers[key]) {
            this.runningServers[key].stop();
            this.runningServers[key] = null
            this.sendStatusUpdate()
        } else {
            console.log("Cant stop unknowen server: " + key)
        }
    }

    deleteBot(key) {
        if (this.runningServers[key]) {
            this.runningServers[key].stop();
            this.runningServers[key] = null
        }
        this.config.deleteBot(key)
        this.sendStatusUpdate()
    }

    getStatus() {
        let allServers = this.config.getAllServers();
        Object.keys(allServers).forEach((key) => {
            if (typeof allServers[key] === 'object') {
                allServers[key]["running"] = (this.runningServers[key] != null)
            }
        })
        return allServers
    }
}

module.exports = BotManager