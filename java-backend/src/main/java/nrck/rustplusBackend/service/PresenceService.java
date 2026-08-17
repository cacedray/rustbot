package nrck.rustplusBackend.service;

import org.springframework.stereotype.Service;

import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Ephemeral friend presence: who is online on a watched game server RIGHT NOW,
 * fed by node-bot's team-roster pushes and read only through the friends list
 * (FriendService decides which sightings a viewer may see).
 *
 * <p>In-memory on purpose: nothing here is written
 * to a collection, so there is no growing Steam-keyed sighting corpus — a
 * backend restart forgets everything and the next roster push refills it.
 * "Online" honestly means "on the live team of a running bot", never "online
 * in Rust".
 */
@Service
public class PresenceService {

    /** One sighting: a bot's team poll currently sees this steamId online. */
    public record Sighting(String botId, String ownerId, String serverName, long onlineSince) {
    }

    // steamId -> (botId -> sighting). Several bots can watch one player (two
    // teams on one server); each maintains its own entry.
    private final Map<String, Map<String, Sighting>> sightings = new ConcurrentHashMap<>();

    /**
     * A roster push from one bot: these steamIds are online there, everyone
     * else this bot previously reported is not. An existing sighting keeps its
     * onlineSince — "online for 12m" must not reset on an unrelated roster
     * change (someone else joining the team).
     */
    public void applyRoster(String botId, String ownerId, String serverName, List<String> onlineSteamIds, long now) {
        Map<String, Long> since = new ConcurrentHashMap<>();
        sightings.forEach((steamId, byBot) -> {
            Sighting s = byBot.get(botId);
            if (s != null) since.put(steamId, s.onlineSince());
        });
        dropBot(botId);
        for (String steamId : onlineSteamIds) {
            long onlineSince = since.getOrDefault(steamId, now);
            sightings.computeIfAbsent(steamId, k -> new ConcurrentHashMap<>())
                    .put(botId, new Sighting(botId, ownerId, serverName, onlineSince));
        }
    }

    /** The bot stopped (or was deleted): none of its sightings are live any more. */
    public void dropBot(String botId) {
        sightings.values().forEach(byBot -> byBot.remove(botId));
        sightings.entrySet().removeIf(e -> e.getValue().isEmpty());
    }

    /** Every live sighting of one steamId (callers filter by what the viewer may see). */
    public List<Sighting> sightingsOf(String steamId) {
        Map<String, Sighting> byBot = steamId == null ? null : sightings.get(steamId);
        return byBot == null ? List.of() : List.copyOf(byBot.values());
    }
}
