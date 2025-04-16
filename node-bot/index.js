const RustPlusBot = require('./rustplus/RustPlusBot.js')
const DiscordBot = require('./discord/DiscordBot.js')

const { Client, GatewayIntentBits } = require('discord.js');
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent]});


    //var rustplus = new RustPlus(
   //     process.env.SERVER_IP, process.env.APP_PORT, process.env.STEAM_ID, process.env.PLAYER_TOKEN
    //);

    // wait until connected before sending commands
  //  rustplus.on('connected', () => {

        // ready to send requests
     //   rustplus.sendTeamMessage('Hello from rustplus.js!');

//});

var discordBot = new DiscordBot(client, process.env.DISCORD_BOT_TOKEN, process.env.DISCORD_BOT_ID)
discordBot.startup()