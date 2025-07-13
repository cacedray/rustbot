const RustPlus = require('@liamcottle/rustplus.js');


class RustPlusBot {
    
    constructor(server, port, playerId, playerToken) {
        this.rustplus = new RustPlus(server, port, playerId, playerToken)
        this.rustplus.connect()
        this.rustplus.on("connected", () => {
            this.rustplus.sendTeamMessage('Hello from rustplus.js!');
        })
    }

    sendTeamMessage(message) {
        this.rustplus.sendTeamMessage(message);
    }

    
}

module.exports = RustPlusBot;