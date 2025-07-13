const RustPlus = require('@liamcottle/rustplus.js');
const fs = require('fs');

class RustPlusBot {

    markers = new Set();
    run = 0
    size = 0

    constructor(server, port, playerId, playerToken) {
        this.rustplus = new RustPlus(server, port, playerId, playerToken)
        this.rustplus.connect()
        this.rustplus.on("connected", () => {
            //TODO: CHANGE STARTUP MSG
            //this.rustplus.sendTeamMessage('Test');
            this.handleTeamCommands();
            this.initMapMarkers();

            this.mapEvents();
        })
    }

    handleTeamCommands() {
        this.rustplus.on('message', (message) => {
            if (message.broadcast) {
                console.log(message.broadcast)
                if (message.broadcast.teamMessage.message.message === "!pop") {
                    this.rustplus.getInfo((message) => {
                        this.rustplus.sendTeamMessage("Currently " + message.response.info.players + " out of " + message.response.info.maxPlayers + " playing.")
                    })
                }
            }
        })
    }

    sendTeamMessage(message) {
        this.rustplus.sendTeamMessage(message);
    }

    downloadMap() {
        this.rustplus.getMap((message) => {
            fs.writeFileSync('./map.jpg', message.response.map.jpgImage);
        })
    }

    initMapMarkers() {
        this.rustplus.getMapMarkers((message) => {
            for (let marker of message.response.mapMarkers.markers) {
                this.markers.add(marker.id);
            }
        })
    }

    refreshMapMarkers() {
        if (this.run === 0) {
            this.run = 1
            return;
        }

        this.rustplus.getMapMarkers((message) => {
            //console.log(message.response.mapMarkers.markers.length)
            for (let marker of message.response.mapMarkers.markers) {
    
                if (!this.markers.has(marker.id) && marker.type === 3) {
                    this.rustplus.sendTeamMessage("New Vendy placed: \"" + marker.name + "\" at " + this.mapCoords(marker))
                }
            }   

            this.markers = new Set();

            for (let marker of message.response.mapMarkers.markers) {
                this.markers.add(marker.id);
            }
        })
    }

    mapEvents() {
        setInterval(() => {
            this.refreshMapMarkers();
        }, 1000)
    }   
    

    mapCoords(marker) {
        let x = parseFloat(marker.x);
        let y = parseFloat(marker.y);

        let cellsize = 4500 / 30
        console.log(x + " " + y + " " + cellsize)
        let col = Math.floor(x / cellsize)
        let row = Math.floor(y / cellsize)
        
        let letter = ""

        if (col > 25) {
            letter +=  'A'
        }

        letter += String.fromCharCode(65 + (col % 26))

        console.log(letter + " " + (29 - row))
        return letter += (29 - row)
    }   

}

module.exports = RustPlusBot;