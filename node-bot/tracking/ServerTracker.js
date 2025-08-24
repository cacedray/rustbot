const Gamedig = require('gamedig');
const axios = require('axios');

class ServerTracker {

    constructor(rustbot) {
        this.rustbot = rustbot
        //this.startup()
        //this.fetchServerInfo(14876729, process.env.BATTLEMETRICS)
        this.playerInfo(1169227937, process.env.BATTLEMETRICS)
        //this.fetchUniquePlayers(14876729, process.env.BATTLEMETRICS)    
    }

    async startup() {
        try {
            console.log(this.rustbot.serverip)
            const state = await Gamedig.query({
                type: 'rust',
                host: this.rustbot.serverip,
                port: 28010
        });
        console.log(state.players)

        } catch (error) {
            console.error("Server is offline or not reachable:", error);
        }   
    }

    async fetchServerInfo(serverId, token) {
        const url = `https://api.battlemetrics.com/servers/${serverId}`;
        const headers = { Authorization: `Bearer ${token}`};
  
        const { data } = await axios.get(url, { headers });
        console.log(data.data)
        return data.data;
    }
    
    async playerInfo(playerID, token) {
        const url = `https://api.battlemetrics.com/players/${playerID}`;
        const headers = { Authorization: `Bearer ${token}`};
  
        const { data } = await axios.get(url, { headers });
        console.log(data.data)
        return data.data;
    }

    async fetchUniquePlayers(serverId, token) {
        const url = `https://api.battlemetrics.com/servers/${serverId}/unique-player-history`;
        const headers = { Authorization: `Bearer ${token}` };
  
        const { data } = await axios.get(url, { headers });
        console(data.data.relationships)
        return data.data;
    }
}

module.exports = ServerTracker
