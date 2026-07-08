package nrck.rustplusBackend.model;

import com.fasterxml.jackson.annotation.JsonIgnore;
import lombok.AllArgsConstructor;
import lombok.Getter;
import lombok.NoArgsConstructor;
import lombok.Setter;
import org.springframework.data.annotation.Id;
import org.springframework.data.mongodb.core.index.Indexed;
import org.springframework.data.mongodb.core.mapping.Document;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;

@Getter @Setter
@AllArgsConstructor
@NoArgsConstructor
@Document(collection = "rustplusbots")
public class RustPlusBot {

    @Id
    String id;
    String name;
    String ip;
    String port;
    String steam;
    String token;
    String discordChannelId;

    @JsonIgnore
    List<String> allowedUsers;
    // Every dashboard load and pairing resolves bots by owner — indexed.
    @JsonIgnore
    @Indexed
    String ownerId;
    @JsonIgnore
    String ownerName;
    @JsonIgnore
    HashMap<String, String> devices;
    // Persisted !track list for this bot: BattleMetrics playerId -> last-known name.
    // Reloaded by the node-bot tracker on start so tracking survives a redeploy.
    @JsonIgnore
    HashMap<String, String> trackedPlayers;
    // Persisted desired-running state: set true on start, false on stop, so
    // getRunningBots() can restore the set after a backend restart (the cache is in-memory).
    @JsonIgnore
    boolean running;
    // Last seen wipe fingerprint of the game server (wipeTime/seed/mapSize from Rust+
    // getInfo, as strings). The node-bot compares against it to detect a map wipe and
    // then purges this bot's devices — persisted here so a wipe that happens while the
    // bot is offline is still caught on the next start.
    @JsonIgnore
    HashMap<String, String> wipeState;

    public void addAllowedUser(String allowedUser) {
        if (allowedUser.equals(ownerId) || allowedUsers.contains(allowedUser)) return;
        this.allowedUsers.add(allowedUser);
    }

    public void removeAllowedUser(String allowedUser) {
        this.allowedUsers.remove(allowedUser);
    }

    public boolean hasAccess(String usrId) {
        return allowedUsers.contains(usrId) || ownerId.equals(usrId);
    }

    public boolean isBotOwner(String usrId) {
        return usrId.equals(ownerId);
    }

    public void addDevice(RustDevice device) {
        if (devices == null) {
            devices = new HashMap<>();
        }
        devices.put(device.deviceId, device.deviceName);
    }

    // Returns the removed device's name, or null if the id wasn't stored.
    public String removeDevice(String deviceId) {
        if (devices == null) return null;
        return devices.remove(deviceId);
    }

    // Wipe cleanup: drop every paired device. Returns how many were removed.
    public int clearDevices() {
        int count = devices == null ? 0 : devices.size();
        devices = new HashMap<>();
        return count;
    }

    public void updateServername(String serverName) {
        this.name = serverName;
    }
}
