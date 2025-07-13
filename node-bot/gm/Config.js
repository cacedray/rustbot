const fs = require('fs');
const configPath = '../config.json';

class Config {

    constructor() {
        const config = this.loadConfig()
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

}


module.exports = Config