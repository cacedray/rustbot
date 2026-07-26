const WS = require('ws')
const {
    requireControlKey,
    matches: matchesControlKey,
    HEADER: CONTROL_HEADER,
} = require('../util/controlKey.js')
const { makeLog } = require('../util/log.js')

const log = makeLog('wss')

class StatusSocket {

    constructor(botManager) {
        // Same shared secret as the REST control surface. This socket pushes every
        // bot's live status to whoever connects, and it took no credential at all
        // — any process that could reach the port got a running inventory of every
        // tenant's servers.
        this.controlKey = requireControlKey()
        this.wss = new WS.Server({
            port: process.env.STATUS_SOCKET_PORT,
            // Checked during the HTTP upgrade, so an unauthorized client is
            // refused before it ever becomes a websocket.
            verifyClient: (info, done) => {
                if (matchesControlKey(info.req.headers[CONTROL_HEADER], this.controlKey)) {
                    return done(true)
                }
                log.warn(`rejected status socket connection from ${info.req.socket.remoteAddress}`)
                done(false, 401, 'control key required')
            },
        });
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
