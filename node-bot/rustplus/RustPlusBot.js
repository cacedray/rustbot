const RustPlus = require('@liamcottle/rustplus.js');
const fs = require('fs');
const RustCommandHandler = require('./RustCommandHandler.js');
const itemPath = './rustItems.json';
const paymentPath = './paymentIds.json';

class RustPlusBot {

    serverInfo
    markers = new Set();
    run = 0
    size = 0

    constructor(server, port, playerId, playerToken) {
        this.rustplus = new RustPlus(server, port, playerId, playerToken)
        this.RustCommandHandler = new RustCommandHandler(this.rustplus, this)
        this.rustplus.connect()
        this.rustplus.on("connected", () => {
            //TODO: CHANGE STARTUP MSG
            //this.rustplus.sendTeamMessage('Rustbot started!');
            this.handleTeamCommands();
            this.initMapMarkers();
            this.initMapInfo();
            this.allItems = this.initItems();
            this.paymentItems = this.initPayment();
            this.mapEvents();
            this.testInfos();
        })
    }

    handleTeamCommands() {
        this.rustplus.on('message', (message) => {
            if (message.broadcast) {
                if (message.broadcast.teamMessage) {
                    this.RustCommandHandler.handleTeamMessage(message)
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

    initMapInfo() {
        this.rustplus.getInfo((message) => {
            this.serverInfo = message.response.info
        })
    }

    initItems() {
        try {
            const raw = fs.readFileSync(itemPath, 'utf8');
            return JSON.parse(raw);
        } catch (e) {
            console.log('No item file found.');
            return {};
        }
    }

    initPayment() {
        try {
            const raw = fs.readFileSync(paymentPath, 'utf8');
            return JSON.parse(raw);
        } catch (e) {
            console.log('No item file found.');
            return {};
        }
    }

    testInfos() {
        this.rustplus.getMap((message) => {
            //console.log(message)
            //console.log(message.response)
            //console.log(message.response.map)
        })
    }

    refreshMapMarkers() {
        if (this.run === 0) {
            this.run = 1
            return;
        }

        this.rustplus.getMapMarkers((message) => {
            for (let marker of message.response.mapMarkers.markers) {
                if (!this.markers.has(marker.id) && marker.type === 3) {
                    this.rustplus.sendTeamMessage("New Vendy placed in " + this.mapCoords(marker))
                }
            }   

            this.markers = new Set();

            for (let marker of message.response.mapMarkers.markers) {
                this.markers.add(marker.id);
            }
        })
    }

    getItemIdbyName(itemName) {
        const item = this.allItems.find(obj => obj.itemName.toLowerCase() === itemName.toLowerCase());
        return item ? item.itemId : null;
    }

    getPaymentId(payment) {
        const item = this.paymentItems.find(obj => obj.name.toLowerCase() === payment.toLowerCase())
        return item ? item.itemId : null;
    }


    calculatePrices(args) {
        const parts = args.split(/\s+/);
        if (parts.length == 1) {
            //TODO: General search for items in shop without payment item
            this.sendTeamMessage("Wrong syntax! Try: !price \"payment\" \"item\"")
            return
        }

        const payment = parts[0]
        const paymentId = this.getPaymentId(payment)
        const itemName = parts.slice(1).join(" ");
        
        const sellingShops = []

        const itemId = this.getItemIdbyName(itemName)

        if (!itemId) {
            this.sendTeamMessage("No item by the name: " + itemName)
            return;
        }

        this.rustplus.getMapMarkers((message) => {
            for (let marker of message.response.mapMarkers.markers) {

                if (marker.type === 3) {
                    if (marker.sellOrders) {
                        for (let order of marker.sellOrders) {
                            if (order.itemId == itemId && order.currencyId == paymentId) {
                                sellingShops.push([order, marker])
                            }
                        }
                    }
                }
            }
            sellingShops.sort((a, b) => a[0].costPerItem - b[0].costPerItem)

            for (let order of sellingShops) {
                this.sendTeamMessage(itemName + " selling for " + order[0].costPerItem + " " + payment + " in " + this.mapCoords(order[1]))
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
        
        //Not magic since rust grids always 150x150
        let cellsize = 150
        let col = Math.floor(x / cellsize)
        let row = Math.floor(y / cellsize)
        
        let letter = ""

        if (col > 25) {
            letter +=  'A'
        }
        letter += String.fromCharCode(65 + (col % 26))
        
        let grds = parseInt(this.serverInfo.mapSize) / cellsize
        return letter += ((grds - 1) - row)
    }   

}

module.exports = RustPlusBot;