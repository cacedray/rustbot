class RustCommandHandler{

    constructor(rustplus){
        this.rustplus = rustplus;
    }

    handleTeamMessage(message){
        let commandMessage = message.broadcast.teamMessage.message.message;

        const commands = {
            "!pop": () => {
                this.rustplus.getInfo((message) => {
                    this.rustplus.sendTeamMessage("Currently " + message.response.info.players + " out of " + message.response.info.maxPlayers + " playing.")
            })
            },
            "!time": () => {
                this.rustplus.getTime((message) => {
                    this.rustplus.sendTeamMessage("The current Time is: " + this.convertTime(message.response))
                })
            },
            "!help": () => {
                this.rustplus.sendTeamMessage("Available commands: " + Object.keys(commands).join(", "))
            }
        };

        commands[commandMessage]?.();
    }


    convertTime(timeData) {
        const { time, sunrise, sunset } = timeData.time;
        const ingameHour = Math.floor(time);
        const ingameMinutes = Math.round((time - ingameHour) * 60);
        const formattedTime = `${ingameHour.toString().padStart(2, '0')}:${ingameMinutes.toString().padStart(2, '0')}`;

        if (time >= sunrise && time < sunset){
            return formattedTime + " Minutes till sunset: " +Math.round(((sunset - time) / 24) * 60)
        }else {
            let timeUntilSunrise;
            if (time < sunrise){
                timeUntilSunrise = sunrise - time;
            }else {
                timeUntilSunrise = 24 - time + sunrise
            }
            return formattedTime + " Minutes till sunrise: " + Math.round((timeUntilSunrise / 24) * 60)
        }
            
    }

}
module.exports = RustCommandHandler;