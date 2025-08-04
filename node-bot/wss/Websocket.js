const WS = require('ws')

class WebSocket {

    constructor(botManager) {
        this.wss = new WS.Server({ port: 7090 })
        this.botManager = botManager;
        botManager.setWss(this)
        this.setup()
    }

    setup() {
        this.wss.on('connection', function connection(ws) {
            ws.send(botManager.getCurrentStatus())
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