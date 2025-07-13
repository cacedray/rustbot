const BotManager = require('./gm/BotManager.js')
const CLIHandler = require('./gm/CLIHandler.js')

/**
 * Starts the bot
 */
var botManager = new BotManager()

/**
 * Enables CLI usage
 */
var cli = new CLIHandler(botManager)