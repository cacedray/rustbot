package nrck.rustplusBackend.model;

import lombok.AllArgsConstructor;
import lombok.Getter;
import lombok.NoArgsConstructor;
import lombok.Setter;

@Getter @Setter
@AllArgsConstructor
@NoArgsConstructor
public class BotStatus {

    String botId;
    String botOwner;
    String serverIp;
    String servername;
    boolean running;

    public BotStatus(RustPlusBot rustPlusBot, boolean running) {
        this.botId = rustPlusBot.getId();
        this.botOwner = rustPlusBot.getOwnerName();
        this.servername = rustPlusBot.getName();
        this.serverIp = rustPlusBot.getIp();
        this.running = running;
    }

}
