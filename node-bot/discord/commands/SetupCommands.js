const RustPlusBot = require('../../rustplus/RustPlusBot.js')


class SetupCommands {

    constructor(client, channel) {
        this.client = client
        this.channel = channel
    }


    execute(args) {
        if (args.length > 1) {
            this.handleCommand(args)
        }
    }

    handleCommand(args) {
        const command = args[1]

        switch (command) {
            case "bot":
                this.newBot(args)
                break
            case "test":
                this.test()
                break
            default:
                break
        }
    }

    newBot(args) {
        this.channel.send("IP, PORT, ID, TOKEN")
        this.rustplusbot = new RustPlusBot(args[2], args[3], args[4], args[5])
    }

    test() {
        this.rustplusbot.sendTeamMessage('RustPlusBot now connected!');
    }

    newBot2() {
        this.channel.send("Creating new Bot!")
        this.channel.send("Send steam id:")

        const steamID = new Promise(resolve => {
            this.client.once("messageCreate", message => {
                resolve(message.content)
            })
        })

        this.steamID = steamID
        this.channel.send("After steamid")
    }

    getSteamID(message) {
        this.steamID = message.content
        this.channel.send("Send server ip:")
        this.client.once("messageCreate", this.getServerIP)
    }

    getServerIP(message) {
        this.serverIP = message.content
        this.channel.send("Send server port:")
        this.client.once("messageCreate", this.getServerPort)
    }

    getServerPort(message) {
        this.serverPort = message.content
        this.channel.send("Send playerToken:")
        this.client.once("messageCreate", this.getPlayerToken)
    }

    getPlayerToken(message) {
        this.playerToken = message.content
        this.rustplusbot = new RustPlusBot(this.serverIP, this.serverPort, this.steamID, this.playerToken)
    }

}



module.exports = SetupCommands