const BotManager = require('./gm/BotManager.js')
const CLIHandler = require('./gm/CLIHandler.js')
const RestHandler = require('./rest/RestHandler.js')
const WebSocket = require('./wss/Websocket.js')

/**
 * Starts the bot
 */
var botManager = new BotManager()

/**
 * Enables CLI usage
 */
var cli = new CLIHandler(botManager)

/**
 * Start REST Server
 */
var rest = new RestHandler(botManager)

/**
 * Start WebSocket
 */
var wss = new WebSocket(botManager)