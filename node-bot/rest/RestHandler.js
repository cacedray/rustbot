const express = require('express');

const statusRoute = require('./routes/status')
const addServerRoute = require('./routes/addServer')

const port = 2266;

class RestHandler {    

    constructor(rustplusbot) {
        this.rustplusbot = rustplusbot
        this.app = express()
        this.app.use(express.json())
        this.createRoutes()
        this.startListen(port)
    }

    createRoutes() {
        this.app.use('/status', statusRoute(this.rustplusbot))
        this.app.use('/server', statusRoute(this.rustplusbot))
    }

    startListen(port) {
        this.app.listen(port, () => {
            console.log(`API listening at http://localhost:${port}`);
        })
    }

}

module.exports = RestHandler;