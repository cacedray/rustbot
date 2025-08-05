const fs = require('fs');
const configPath = './config.json';

class Config {

    constructor() {
        this.config = this.loadConfig()
    }

    loadConfig() {
        try {
            const raw = fs.readFileSync(configPath, 'utf8');
            return JSON.parse(raw);

        } catch (e) {
            console.log('No config file found, starting with empty config.');
            return {};
        }
    }

    updateConfig(key, value) {
        this.config[key] = value;
        saveConfig(this.config);
    }

    saveConfig(config) {
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
        console.log('Config saved.');
    }

    get(key) {
        return this.config.get(key)
    }

    saveAuth(values) {
        this.config['auth'] = values
        this.saveConfig(this.config)
    }

    deleteBot(key) {
        delete this.config[key]
        this.saveConfig(this.config)
    }

    saveServer(key, values) {
        this.config[key] = {}
        this.config[key]['ip'] = values[0]
        this.config[key]['port'] = values[1]
        this.config[key]['steamId'] = values[2]
        this.config[key]['token'] = values[3]
        this.saveConfig(this.config)
    }

    addServer(body) {
        this.config[body.name] = body.bot
        this.saveConfig(this.config)
    }

    getServer(key) {
        return this.config[key]
    }

    getAllServers() {
        return { ...this.config };
    }

}


module.exports = Config