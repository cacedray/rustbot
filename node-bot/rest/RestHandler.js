const express = require('express');
const cors = require('cors');

const statusRoute = require('./routes/status')
const addServerRoute = require('./routes/bots')

const port = 2266;

class RestHandler {    

    constructor(rustplusbot) {
        this.rustplusbot = rustplusbot
        this.app = express()

        this.app.use(cors({
          origin: 'http://home.example.net:5173',
        }));

        this.app.use(express.json())
        this.createRoutes()
        this.startListen(port)
    }

    createRoutes() {
        this.app.use('/status', statusRoute(this.rustplusbot))
        this.app.use('/bots', addServerRoute(this.rustplusbot))
    }

    startListen(port) {
        this.app.listen(port, () => {
            console.log(`API listening at http://home.example.net:5173:${port}`);
        })
    }

}

module.exports = RestHandler;