require('dotenv').config();

class DiscordBot {

    constructor(client, token, botID) {
        this.client = client
        this.token = token
        this.botID = botID
    }

    startup() {
        this.client.login(this.token);
        this.client.on('ready', () => {
            console.log("Discord bot has started.");
            this.checkForChannel()
            this.listenToMessages()
        });
    }

    checkForChannel() {
        const channelName = "rustplusbot"
        const guild = this.client.guilds.cache.get(this.botID)
    
        this.channel = guild.channels.cache.find(ch => 
            ch.name.toLowerCase() === channelName.toLowerCase() && ch.type === 0
        )

        if (this.channel === undefined) {
            this.createChannel(guild, channelName)
        }
    }

    createChannel(guild, channelName) {
        try {
            this.channel = guild.channels.create({
                name: channelName,
                type: 0,
                reason: "The bots channels wasnt created yet"
            })
            console.log("Bot channel created.")
        } catch {
            console.log("Error creating bot channel!")
        }
    }

    listenToMessages() {
        this.client.on("messageCreate", message => {
            if (!message.content.startsWith("!") || message.author.bot) return;

            //TODO: handle incoming commands
            
        })

    }

}

module.exports = DiscordBot;