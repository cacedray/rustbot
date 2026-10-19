package nrck.rustplusBackend.model;

import com.fasterxml.jackson.annotation.JsonProperty;
import lombok.AllArgsConstructor;
import lombok.Data;
import lombok.NoArgsConstructor;

import java.util.List;

@AllArgsConstructor
@NoArgsConstructor
@Data
public class BotData {

    String botId;
    String serverName;
    String serverIp;
    String serverPort;
    String ownerName;
    List<String> addedUsers;
    boolean running;
    // True when the requesting user owns this bot (vs. it being shared with them).
    // @JsonProperty keeps the JSON key "isOwner" — Lombok's isOwner() getter would
    // otherwise serialize as "owner".
    @JsonProperty("isOwner")
    boolean isOwner;
    //TODO: DISCORD INFO

    public BotData(RustPlusBot bot, List<String> addedUsers, boolean running, boolean isOwner) {
        this.botId = bot.getId();
        this.serverName = bot.getName();
        this.serverIp = bot.getIp();
        this.serverPort = bot.getPort();
        this.ownerName = bot.getOwnerName();
        this.addedUsers = addedUsers;
        this.running = running;
        this.isOwner = isOwner;
    }

}
