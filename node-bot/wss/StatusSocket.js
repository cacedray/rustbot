const WS = require('ws')

class StatusSocket {

    constructor(botManager) {
        this.wss = new WS.Server({ port: process.env.STATUS_SOCKET_PORT });
        this.botManager = botManager;
        this.botManager.setWss(this)
        this.setup()
    }

    setup() {
        // Push the current status to every fresh connection. (A server-level
        // "message" handler used to sit here too — WS.Server never emits that
        // event, only individual sockets do, so it was dead code.)
        const self = this
        this.wss.on('connection', function connection(ws) {
            const message = JSON.stringify(self.botManager.getCurrentStatus())
            ws.send(message)
        })
    }

    sendStatusUpdate(status) {
        this.wss.clients.forEach(function each(client) {
            if (client.readyState === WS.OPEN) {
                client.send(JSON.stringify(status))
            }
        })
    }

}

module.exports = StatusSocket