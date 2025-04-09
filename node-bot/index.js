require('dotenv').config();

const { Client, GatewayIntentBits } = require('discord.js');
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent]});
const RustPlus = require('@liamcottle/rustplus.js');

client.on('ready', () => {
    console.log("Bot is ready");
});

client.on('messageCreate', msg => {
    if (msg.content == "ping") {
        msg.reply({
            content: "pong",
        });
    }
});

    var rustplus = new RustPlus(
        process.env.SERVER_IP, process.env.APP_PORT, process.env.STEAM_ID, process.env.PLAYER_TOKEN
    );

    // wait until connected before sending commands
    rustplus.on('connected', () => {

        // ready to send requests
        rustplus.sendTeamMessage('Hello from rustplus.js!');

});

// connect to rust server
rustplus.connect();


client.login(process.env.DISCORD_BOT_ID);