class RustCommandHandler{

    constructor(rustplus, rustBot){
        this.rustBot = rustBot;
        this.rustplus = rustplus;
    }

    handleTeamMessage(message){
        let commandMessage = message.broadcast.teamMessage.message.message;
        const parts = commandMessage.split(/\s+/);

        const baseCommand = parts[0].toLowerCase();
        const args = parts.slice(1);


        const commands = {
            "!pop": (args) => {
                this.rustplus.getInfo((message) => {
                    this.rustplus.sendTeamMessage("Currently " + message.response.info.players + " out of " + message.response.info.maxPlayers + " playing.")
            })
            },
            "!time": (args) => {
                this.rustplus.getTime((message) => {
                    this.rustplus.sendTeamMessage("The current Time is: " + this.convertTime(message.response))
                })
            },
            "!help": (args) => {
                this.rustplus.sendTeamMessage("Available commands: " + Object.keys(commands).join(", "))
            },
            "!price": (args) => {
                this.rustBot.calculatePrices(args)
            },
            "!heli": (args) => {
                this.rustBot.heliInfo(args)
            },
            "!track": (args) => {
                this.rustBot.playerInfo(args)
            },
            "!toggle": (args) => {
                this.rustBot.toggleDevice(args)
            },
            "!toggleh": (args) => {
                this.rustBot.toggleHDeviceDirect(args)
            },
            "!adddevice": (args) => {
                this.rustBot.addDevice(args)
            },
            "!cargo": (args) => {
                this.rustBot.cargoInfo(args)
            },
            "!small": (args) => {
                this.rustBot.smallInfo(args)
            },
            "!large": (args) => {
                this.rustBot.largeInfo(args)
            }
        };

        commands[baseCommand]?.(args.join(" "));
    }


    convertTime(timeData) {
        const { time, sunrise, sunset } = timeData.time;
        const ingameHour = Math.floor(time);
        const ingameMinutes = Math.round((time - ingameHour) * 60);
        const formattedTime = `${ingameHour.toString().padStart(2, '0')}:${ingameMinutes.toString().padStart(2, '0')}`;

        if (time >= sunrise && time < sunset) {
            return formattedTime + " Minutes till sunset: " + Math.round(((sunset - time) / 24) * 60)
        } else {
            let timeUntilSunrise;
            if (time < sunrise) {
                timeUntilSunrise = sunrise - time;
            } else {
                timeUntilSunrise = 24 - time + sunrise
            }
            return formattedTime + " Minutes till sunrise: " + Math.round((timeUntilSunrise / 24) * 45)
        }       
    }
}

module.exports = RustCommandHandler;