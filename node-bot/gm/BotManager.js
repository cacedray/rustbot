const RustPlusBot = require('../rustplus/RustPlusBot.js')
const DiscordBot = require('../discord/DiscordBot.js')
const { Client, GatewayIntentBits } = require('discord.js');


const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] });


class BotManager {

    runningServers = {}
    fcmConnections = {}

    constructor() {
    }

    setWss(wss) {
        this.wss = wss
    }

    setRest(rest) {
        this.rest = rest
    }

    setFCMListener(fcm) {
        this.fcm = fcm
    }

    addDevice(botId, deviceId, deviceName) {
        this.rest.addDevice(botId, deviceName, deviceId)
    }

    getDeviceId(botId, devicename) {
        return this.rest.getDevices(botId).then(devices => {

        const entry = Object.entries(devices).find(([id, name]) => name === devicename);

        if (!entry) {
            throw new Error(`Device "${devicename}" not found`);
        }

        const [deviceId] = entry;
        return deviceId;
        });
    }

    getCurrentStatus() {
        return this.getStatus()
    }

    sendStatusUpdate() {
        this.wss.sendStatusUpdate(this.getStatus())
    }

    startServer(botId, serverIp, serverPort, steam, token) {
        this.runningServers[botId] = new RustPlusBot(botId, serverIp, serverPort, steam, token, this)
        this.sendStatusUpdate()
    }

    initServer(botId, serverIp, serverPort, steam, token) {
        this.runningServers[botId] = new RustPlusBot(botId, serverIp, serverPort, steam, token, this)
        this.sendStatusUpdate()
        return this.runningServers[botId].getServerName()
    }


    stopServer(botId) {
        if (this.runningServers[botId]) {
            this.runningServers[botId].stop();
            this.runningServers[botId] = null
            this.sendStatusUpdate()
        } else {
            console.log("Tried stopping unknowen bot: " + botId)
        }
    }

    getServerName(botId) {
        console.log(this.runningServers[botId].serverName)
        return this.runningServers[botId].serverName
    }

    getStatus() {
        const botIds = Object.keys(this.runningServers).filter(id => this.runningServers[id] !== null);
        return botIds;
    }

    sendNameUpdate(botId, newName) {
        this.rest.sendNameUpdate(botId, newName)
    }

    fcmListen(androidId, securityToken, userId) {
        if (this.fcmConnections[userId]) {
            console.log("pre delte" + this.fcmConnections[userId])
            this.fcmConnections[userId].destroy();
            this.fcmConnections[userId] = null
            return false;
        }
        this.fcmConnections[userId] = this.fcm.startListener(androidId, securityToken, userId)
        console.log("after add" + this.fcmConnections[userId])
        return true;
    }

    addBotFromFCM(serverIp, serverPort, steam, token, userId) {
        this.rest.addBotFromFCM(serverIp, serverPort, steam, token, userId)
    }

    getFCMState(userId) {
        if (this.fcmConnections[userId]) {
            return true
        }
        return false
    }
}

module.exports = BotManager