const WS = require('ws')

class StatusSocket {

    constructor(botManager) {
        this.wss = new WS.Server({ port: 7090 })
        this.botManager = botManager;
        this.botManager.setWss(this)
        this.setup()
    }

    setup() {
        var status = this.botManager.getCurrentStatus()
        this.wss.on('connection', function connection(ws) {
            const message = JSON.stringify(status)
            ws.send(message)
        })
    }

    sendStatusUpdate(status) {
        const message = JSON.stringify(status)

        this.wss.clients.forEach(function each(client) {
            if (client.readyState === WebSocket.OPEN) {
                client.send(message)
            }
        })
    }

}

module.exports = StatusSocket