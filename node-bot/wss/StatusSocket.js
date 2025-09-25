const WS = require('ws')

class StatusSocket {

    constructor(botManager) {
        this.wss = new WS.Server({ port: 7090 })
        this.botManager = botManager;
        this.botManager.setWss(this)
        this.setup()
    }

    setup() {
        const self = this
        this.wss.on('connection', function connection(ws) {
            const message = JSON.stringify(self.botManager.getCurrentStatus())
            ws.send(message)
        })

        this.wss.on("message", function connection(ws) {
            const message = JSON.stringify(self.botManager.getCurrentStatus())
            ws.send(message)
        })
    }

    sendStatusUpdate(status) {
        console.log("Sending update")
        this.wss.clients.forEach(function each(client) {
            if (client.readyState === WS.OPEN) {
                client.send(JSON.stringify(status))
            }
        })
    }

}

module.exports = StatusSocket