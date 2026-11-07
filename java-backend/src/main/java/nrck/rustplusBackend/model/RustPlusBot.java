package nrck.rustplusBackend.model;

import com.fasterxml.jackson.annotation.JsonIgnore;
import com.fasterxml.jackson.annotation.JsonProperty;
import lombok.AllArgsConstructor;
import lombok.Getter;
import lombok.NoArgsConstructor;
import lombok.Setter;
import org.springframework.data.annotation.Id;
import org.springframework.data.mongodb.core.index.CompoundIndex;
import org.springframework.data.mongodb.core.index.Indexed;
import org.springframework.data.mongodb.core.mapping.Document;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;

@Getter @Setter
@AllArgsConstructor
@NoArgsConstructor
@Document(collection = "rustplusbots")
// "Which bots are on this game server" — asked by the one-Rustbot-per-team rule
// on every start AND by the FCM teammate routing on every smart-alarm trigger,
// which is a hot path (alarms are the thing users most want to be instant). It
// was a full collection scan. Compound, not two singles: the pair is how the
// server is identified, and an {ip,port} index also covers an ip-only lookup
// (FCM payloads that carry no port) because ip is its prefix.
@CompoundIndex(name = "ip_port", def = "{'ip': 1, 'port': 1}")
public class RustPlusBot {

    @Id
    String id;
    String name;
    String ip;
    String port;
    String steam;
    String token;
    // Facepunch's relay id for the game server (a GUID: the pairing push's `id`).
    // Since 2026-11-06 updated servers refuse direct Rust+ connections, bots reach
    // them through wss://companion-rust.facepunch.com/socket/{serverId}, and their
    // pairing pushes carry NO ip/port, so for those bots this is the only address
    // there is (docs/rustplus-relay.md). ip/port stay null on such a bot.
    // NOT @JsonIgnore: it rides the /bots/start payload, which is how node-bot
    // picks the route (serverId -> relay, else ip/port -> direct). Sparse because
    // legacy bots have none until they are paired again.
    @Indexed(sparse = true)
    String serverId;
    // Resolved on every Discord command once the bridge is its own process, and
    // cleared off other bots on each bind (see RustPlusService.addDiscordChannel).
    // Sparse: null for every bot nobody has bound, which is most of them.
    //
    // READ_ONLY, not @JsonIgnore: startBot() POSTs this whole object to the node,
    // which needs the value — but it was also the ONLY binding field a client
    // could set, so `POST /bots/new {"ip":…,"discordChannelId":"<someone else's
    // channel>"}` bound a stranger's channel to your bot with no !bind and no
    // permission check at all. Jackson now writes it out and refuses to read it in.
    @JsonProperty(access = JsonProperty.Access.READ_ONLY)
    @Indexed(sparse = true)
    String discordChannelId;
    // !teamtimes chat toggle (teammate online/offline + AFK announcements) —
    // persisted so the setting survives node-bot restarts/redeploys. Default
    // false; docs predating the field read as false. NOT @JsonIgnore on
    // purpose: startBot() POSTs this whole object to the node-bot's
    // /bots/start, which reads the flag from that payload.
    boolean teamTimesEnabled;
    // Hibernation clock: epoch ms of the last time ANY teammate was seen
    // online (node-bot pushes it, throttled). After 24h without one the bot
    // hibernates (marker/BM polling released); persisting the stamp here means
    // a node-bot redeploy resumes that countdown instead of restarting it.
    // NOT @JsonIgnore — rides the /bots/start payload like teamTimesEnabled.
    // Long (not long): docs predating the field must read as null/unknown,
    // not as epoch 0 (which would boot every legacy bot into hibernation).
    Long lastTeamOnlineAt;
    // Per-TEAM-MEMBER last-seen-online stamps (steamId -> epoch ms) for the
    // web team panel's "last online 2d5h ago" — node-bot pushes the whole map
    // (throttled like the clock above). NOT @JsonIgnore: rides the
    // /bots/start payload so the stamps survive node-bot redeploys.
    HashMap<String, Long> teamLastOnline;

    // findByAllowedUsersContaining ran as a full collection scan on every
    // dashboard load, every login, every status fan-out and every FCM route —
    // the hottest read in the system, unindexed. Mongo indexes array fields
    // element-wise, so this one query shape is covered by a plain @Indexed.
    @JsonIgnore
    @Indexed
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
    // Epoch ms of the last start that was a DECISION: a dashboard/admin press or an
    // arriving pairing. The restore pass after a node-bot reconnect deliberately
    // leaves it alone — that continues an existing run rather than beginning one, and
    // resetting it there would make every bot equally "new" after each redeploy.
    // Read by RunningBotQuota to pick which bot gives up its slot when an account at
    // its running limit pairs another server. null on documents that predate the
    // field, which sorts them oldest. @JsonIgnore: the node-bot has no use for it.
    @JsonIgnore
    Long lastStartedAt;
    // Last seen wipe fingerprint of the game server (wipeTime/seed/mapSize from Rust+
    // getInfo, as strings). The node-bot compares against it to detect a map wipe and
    // then purges this bot's devices — persisted here so a wipe that happens while the
    // bot is offline is still caught on the next start.
    @JsonIgnore
    HashMap<String, String> wipeState;
    // Named device groups (!togglegroup): group name -> members + the group's own
    // on/off state. Kept consistent with `devices` below (removals prune members,
    // wipe clears everything).
    @JsonIgnore
    HashMap<String, DeviceGroup> deviceGroups;
    // Map-placed player groups (live dashboard): grid-cell name -> position +
    // BM members. The node-bot owns the logic and pushes the whole map; it
    // clears them itself on wipe (positions/names are per-map).
    @JsonIgnore
    HashMap<String, TrackedGroup> trackedGroups;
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
    // Also prunes the id from every device group so groups never hold dead ids.
    public String removeDevice(String deviceId) {
        if (devices == null) return null;
        String removed = devices.remove(deviceId);
        if (removed != null && deviceGroups != null) {
            deviceGroups.values().forEach(group -> {
                if (group.getDevices() != null) group.getDevices().remove(deviceId);
            });
        }
        return removed;
    }

    // Wipe cleanup: drop every paired device — and every group with them (all
    // member ids are dead after a wipe). Returns how many devices were removed.
    public int clearDevices() {
        int count = devices == null ? 0 : devices.size();
        devices = new HashMap<>();
        deviceGroups = new HashMap<>();
        return count;
    }

    public void updateServername(String serverName) {
        this.name = serverName;
    }
}
