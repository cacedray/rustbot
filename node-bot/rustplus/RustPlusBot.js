const RustPlus = require('@liamcottle/rustplus.js');
const fs = require('fs');
const RustCommandHandler = require('./RustCommandHandler.js');
const ServerTracker = require('../tracking/ServerTracker.js');
const { clearInterval } = require('timers');
const itemPath = './rustItems.json';
const paymentPath = './paymentIds.json';

class RustPlusBot {

    serverName = "undefined"
    mapInterval
    lastHeli = 0
    heliMarker
    serverInfo
    markers = new Set();
    playerMarkers = new Set()
    run = 0
    size = 0
    teamInfo

    constructor(botId, server, port, playerId, playerToken, botManager) {
        this.botId = botId;
        this.server = server
        this.port = port
        this.playerId = playerId
        this.playerToken = playerToken
        this.botManager = botManager
        this.rustplus = new RustPlus(server, port, playerId, playerToken)

        //this.serverTracker = new ServerTracker(this)
        this.RustCommandHandler = new RustCommandHandler(this.rustplus, this)
        this.rustplus.connect()
        this.rustplus.on("connected", () => {
            this.rustplus.sendTeamMessage('Rustbot started!');
            this.startUp()
        })
    }

    startUp() {
        this.allItems = this.initItems();
        this.paymentItems = this.initPayment();
        this.run = 0

        this.handleTeamCommands();
        this.initMapMarkers();
        this.mapEvents()
        this.setServerInfo()
        this.setTeamInfo()
        this.startConnectionChecker()
    }

    startConnectionChecker() {
        clearInterval(this.connectionInterval)
        this.connectionInterval = null;

        setTimeout(() => {
            this.connectionInterval = setInterval(() => {
                this.keepConAlive();
            }, 5000);
        }, 5000);
    }

    keepConAlive() {
        if (!this.rustplus.websocket || !this.rustplus.isConnected()) {
            clearInterval(this.mapInterval)
            console.log(this.rustplus.websocket.readyState)
            this.rustplus = new RustPlus(this.server, this.port, this.playerId, this.playerToken)
            this.RustCommandHandler = new RustCommandHandler(this.rustplus, this)
            try {
                this.rustplus.connect();
            } catch(err) {
                console.log(this.botId + "timed out. Reconnecting...")
            }

            this.rustplus.on("connected", () => {
                this.rustplus.sendTeamMessage('Rustbot started!');
                this.startUp()
            })
        }
    }

    setTeamInfo() {
        this.rustplus.getTeamInfo((msg) => {
            this.teamInfo = msg.response.teamInfo
        })
    }

    setServerInfo() {
        this.rustplus.getInfo((res) => {
            if (res.response.info) {
                this.serverInfo = res.response.info
                this.serverName = res.response.info.name
                this.botManager.sendNameUpdate(this.botId, this.serverName)
            }
        })
    }
    
    toggleHDeviceDirect(args) {
        const parts = args.split(/\s+/);
        if (parts.length == 0) {
            //TODO: General search for items in shop without payment item
            this.sendTeamMessage("Wrong syntax! Use !toggleH \"deviceID\"")
            return
        }

        this.rustplus.getEntityInfo(parts[0], (message) => {
            if (!message.response.entityInfo) {
                return
            }

            this.isOn = (message.response.entityInfo.payload.value != null)
            this.rustplus.setEntityValue(parts[0], !this.isOn, (res) => {
                //console.log(res.response)
            })
        })
        this.devideId = null
        this.isOn = null
    }

    addDevice(args) {
        const parts = args.split(/\s+/);
        if (parts.length <= 1) {
            this.sendTeamMessage("Wrong syntax! Use !addDevice \"devicename\" \"deviceid\"")
            return
        }
        this.botManager.addDevice(this.botId, parts[0], parts[1])
    }

    toggleDevice(args) {
        const parts = args.split(/\s+/);
        if (parts.length == 0) {
            this.sendTeamMessage("Wrong syntax! Use !toggle \"devicename\"")
            return
        }
        
        this.botManager.getDeviceId(this.botId, parts[0]).then(id => {
            if (!id) {
                this.sendTeamMessage("Device not found!")
                return
            }

            this.rustplus.getEntityInfo(id, (message) => {
                this.isOn = (message.response.entityInfo.payload.value != null)
                this.rustplus.setEntityValue(id, !this.isOn, (res) => {
                    this.sendTeamMessage(parts[0] + " is now turned " + (this.isOn ? "off" : "on"));
                })
            })
        })
        this.isOn = null
    }

    stop() {
        clearInterval(this.mapInterval);
        this.rustplus.disconnect();
    }

    handleTeamCommands() {
        this.rustplus.on('message', (message) => {
            if (message.broadcast && message.broadcast.teamMessage) {
                this.RustCommandHandler.handleTeamMessage(message)
            }
        })
    }

    sendTeamMessage(message) {
        this.rustplus.sendTeamMessage(message);
    }

    initMapMarkers() {
        this.rustplus.getMapMarkers((message) => {
            if (message.response.mapMarkers != null) {
                for (let marker of message.response.mapMarkers.markers) {
                    //So cargo and heli stil trigger if rust bot started while already out
                    if (marker.type != 8 && marker.type != 5) {
                        this.markers.add(marker.id);
                    }
                }
            }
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

    heliInfo() {
        if (this.lastHeli == 0) {
            this.sendTeamMessage("Patrol Helicopter hasnt been seen yet.")
        } else {
            if (this.heliMarker) {
                this.sendTeamMessage("Patrol helicopter is currently in " + this.mapCoords(this.heliMarker))
            } else {
                if (this.heliLeft) {
                    let minutes = Math.floor(((Date.now() - this.heliLeft) / 1000) / 60)
                    this.sendTeamMessage("Last Heli left " + minutes + " minutes ago.")
                    return
                }
                let minutes = Math.floor(((Date.now() - this.lastHeli) / 1000) / 60)
                this.sendTeamMessage("Last heli spawned " + minutes + " minutes ago.")
            }
        }
    }

    cargoInfo() {
        if (!this.lastCargo) {
            this.sendTeamMessage("Cargo hasnt been seen yet.")
        } else {
            if (this.cargoMarker) {
                this.sendTeamMessage("Cargo is currently in " + this.mapCoords(this.cargoMarker))
            } else {
                if (this.cargoLeft) {
                    let minutes = Math.floor(((Date.now() - this.cargoLeft) / 1000) / 60)
                    this.sendTeamMessage("Last Cargo left " + minutes + " minutes ago.")
                    return
                }
                let minutes = Math.floor(((Date.now() - this.lastCargo) / 1000) / 60)
                this.sendTeamMessage("Cargo spawned " + minutes + " minutes ago.")
            }
        }
    }

    largeInfo() {
        if (this.lastLarge) {
            let minutes = Math.floor(((Date.now() - this.lastLarge) / 1000) / 60)
            this.sendTeamMessage("Last Large called " + minutes + " minutes ago.")
        } else {
            this.sendTeamMessage("Large hasnt been called yet")
        }
    }

    smallInfo() {
        if (this.lastSmall) {
            let minutes = Math.floor(((Date.now() - this.lastSmall) / 1000) / 60)
            this.sendTeamMessage("Last Small called " + minutes + " minutes ago.")
        } else {
            this.sendTeamMessage("Small hasnt been called yet")
        }
    }

    heliDownCheck(markers) {
        if (this.heliMarker && !markers.has(this.heliMarker.id)) {
            this.sendTeamMessage("Patrol Helicopter down in " + this.mapCoords(this.heliMarker))
            this.heliLeft = Date.now()
            this.heliMarker = null
        }
    }

    cargoLeftCheck(markers) {
        if (this.cargoMarker && !this.markers.has(this.cargoMarker.id)) {
            this.sendTeamMessage("Cargo left.")
            this.cargoLeft = Date.now()
            this.cargoMarker = null
        }
    }

    isRigCH4(rig, marker) {
        if (!rig || !marker) return false;

        const dx = rig.x - marker.x;
        const dy = rig.y - marker.y;
        const distance = Math.sqrt(dx * dx + dy * dy);

        return distance <= 600;
    }

    //TODO: REMEMBER CALLTIME
    checkOilCall(marker) {
        const large = this.map.monuments.find(m => m.token === "large_oil_rig");
        
        if (this.isRigCH4(large, marker)) {
            this.sendTeamMessage("Large rig getting called.")
            this.lastLarge = Date.now()
        }

        const small = this.map.monuments.find(m => m.token === "oil_rig_small");

        if (this.isRigCH4(small, marker)) {
            this.sendTeamMessage("Small rig getting called.")
            this.lastSmall = Date.now()
        }
    }

    refreshMapMarkers() {
        if (this.run === 0) {
            this.run = 1
            return;
        }

        this.rustplus.getMapMarkers((message) => {
            if (!message.response.mapMarkers) {
                return;
            }

            this.playerDiedCheck()
            for (let marker of message.response.mapMarkers.markers) {
                if (!this.markers.has(marker.id)) {
                    if (marker.type === 3) {
                        this.rustplus.sendTeamMessage("New Vendy placed in " + this.mapCoords(marker))
                    }
                    if (marker.type === 8) {
                        this.sendTeamMessage("Heli spawned in " + this.mapCoords(marker))
                        this.heliLeft = null
                        this.lastHeli = Date.now();
                    }
                    if (marker.type === 5) {
                        this.sendTeamMessage("Cargo spawned in " + this.mapCoords(marker))
                        this.cargoLeft = null
                        this.lastCargo = Date.now();
                    }
                    if (marker.type === 4) {
                        this.checkOilCall(marker)
                    }
                }

                if (marker.type === 8) {
                    this.heliMarker = marker
                }
                if (marker.type === 5) {
                    this.cargoMarker = marker
                }
            }

            this.markers = new Set();
            for (let marker of message.response.mapMarkers.markers) {
                this.markers.add(marker.id);
            }

            this.heliDownCheck(this.markers)
            this.cargoLeftCheck(this.markers)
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

    handlePlayerDeath(player) {
        this.sendTeamMessage(player.name + " died in " + this.mapCoords(player))
    }

    playerDiedCheck() {
        this.rustplus.getTeamInfo((msg) => {

            if (msg.response.teamInfo) {
                for (let member of msg.response.teamInfo.members) {
                    if (!member.isAlive && this.teamInfo.members.some(m => m.steamId.equals(member.steamId) && m.isAlive)) {
                        this.handlePlayerDeath(member)
                    }
                }
                this.teamInfo = msg.response.teamInfo
            }
        })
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
        this.rustplus.getMap((message) => {
            this.map = message.response.map
        })

        this.mapInterval = setInterval(() => {
            this.refreshMapMarkers();
        }, 1000)
    }


    mapCoordsInMap(x, y, mapSize) {
        //Not magic since rust grids always 150x150
        let cellsize = 150.0
        let col = Math.floor(x / cellsize)
        let row = Math.floor(y / cellsize)

        let letter = ""

        if (col > 25) {
            letter += 'A'
        }
        letter += String.fromCharCode(65 + (col % 26))

        let grds = Math.floor(mapSize / cellsize)
        return letter += ((grds - 1) - row)
    }

    mapCoordsOutMap(x, y, mapSize) {
        let pos

        if (y < mapSize * 0.2) {
            pos = "Bottom"
        } else if (y < mapSize * 0.8) {
            pos = "Middle"
        } else {
            pos = "Top"
        }

        if (x < mapSize * 0.2) {
            pos += " Left"
        } else if (x < mapSize * 0.8) {
            pos += " Middle"
        } else {
            pos += " Right"
        }

        return pos
    }

    mapCoords(marker) {
        let x = parseFloat(marker.x)
        let y = parseFloat(marker.y);
        let mapSize = parseInt(this.serverInfo.mapSize)

        if (0 < y && y < mapSize && 0 < x && x < mapSize) {
            return this.mapCoordsInMap(x, y, mapSize)
        } else {
            return this.mapCoordsOutMap(x, y, mapSize)
        }
    }

}

module.exports = RustPlusBot;