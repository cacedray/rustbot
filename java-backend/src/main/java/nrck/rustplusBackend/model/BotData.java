package nrck.rustplusBackend.model;

import lombok.AllArgsConstructor;
import lombok.Data;
import lombok.NoArgsConstructor;

import java.util.List;

@AllArgsConstructor
@NoArgsConstructor
@Data
public class BotData {

    String botId;
    String botName;
    String serverName;
    String serverIP;
    String serverPort;
    String ownerName;
    List<String> addedUsers;
    boolean running;
    //TODO: DISCORD INFO

    public BotData(RustPlusBot bot, List<String> addedUsers, boolean running) {
        this.botId = bot.getId();
        this.serverName = bot.getName();
        this.serverIP = bot.getIp();
        this.serverPort = bot.getPort();
        this.ownerName = bot.getOwnerName();
        this.addedUsers = addedUsers;
        this.running = running;
    }

}
