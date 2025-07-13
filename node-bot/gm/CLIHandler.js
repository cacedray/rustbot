const readline = require('readline');

class CLIHandler {

    constructor(botmanager) {
        this.botmanager = botmanager
        this.setup()
    }

    setup() {
        // Create the input interface
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
            prompt: '> '
        });

        // Your variable storage
        const runtimeVars = {};

        // Handle input line by line
        rl.prompt();
        rl.on('line', (line) => {
        const [command, key, ...rest] = line.trim().split(' ');
        const value = rest.join(' ');

        switch (command) {
            case 'set':
                runtimeVars[key] = value;
                console.log(`✔️ Set ${key} = ${value}`);
                break;
            case 'rust':
                if (key === 'init') {
                    this.botmanager.rustStartup(value)
                    break;
                }

                if (key === 'start') {
                    this.botmanager.restart()
                }
                break;
            case 'get':
                console.log(runtimeVars[key] !== undefined
                ? `${key} = ${runtimeVars[key]}`
                : `⚠️ ${key} is not set`);
                break;
            case 'refresh':
                this.botmanager.refresh()
                break;
            case 'exit':
                console.log('👋 Exiting...');
                process.exit(0);
            default:
                console.log(`❓ Unknown command: ${command}`);
        }

        rl.prompt();
        });
    }

}

module.exports = CLIHandler