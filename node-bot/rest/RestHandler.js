const express = require('express');
const cors = require('cors');

const addServerRoute = require('./routes/bots')
const port = 2266;

class RestHandler {    

    constructor(botManager) {
        this.botManager = botManager
        this.app = express()
        
        //TODO: CHANGE TO LOCALHOST WHEN DEPLOY
        this.app.use(cors({
          origin: '*',
        }));

        this.app.use(express.json())
        this.createRoutes()
        this.startListen(port)
    }

    createRoutes() {
        this.app.use('/bots', addServerRoute(this.botManager))
    }

    startListen(port) {
        this.app.listen(port, () => {
            console.log(`Botmanger Api active at Port ${port}`);
        })
    }

}

module.exports = RestHandler;