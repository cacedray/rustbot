package nrck.rustplusBackend.repo;

import nrck.rustplusBackend.model.RustPlusBot;
import org.springframework.data.mongodb.repository.MongoRepository;

import java.util.List;


public interface BotRepository extends MongoRepository<RustPlusBot, String> {

    List<RustPlusBot> findByOwnerId(String ownerId);

    List<RustPlusBot> findByAllowedUsersContaining(String userId);

    // Restart recovery: only the bots that should be running (beats scanning all).
    List<RustPlusBot> findByRunningTrue();

    // Per-user bot cap (app.max-bots-per-user) — a count, not a findByOwnerId().size(),
    // so the check doesn't drag every bot document back on each pairing.
    long countByOwnerId(String ownerId);

    // One-bot-per-team rule: candidates for "is another bot already running in
    // this user's team on this game server". Covered by the {ip, port} compound
    // index on RustPlusBot — it stopped being start-only when the FCM teammate
    // routing started resolving alarms through the same question.
    List<RustPlusBot> findByIpAndPort(String ip, String port);

    // Same lookup for an FCM payload that carries no port. The compound index
    // above serves this too (ip is its prefix).
    List<RustPlusBot> findByIp(String ip);

    // Which bot owns a Discord channel. A List, not an Optional, on purpose:
    // binding was not exclusive until 2026-07-29, so live databases still hold
    // channels claimed by two bots and an Optional would throw on exactly the
    // documents that need healing. addDiscordChannel clears the extras.
    List<RustPlusBot> findByDiscordChannelId(String discordChannelId);

    // Friend-share dashboard ACL: bots whose sticky share list includes this
    // steamId (kept after they leave the group). Covered by the
    // dashboardShareSteamIds index.
    List<RustPlusBot> findByDashboardShareSteamIdsContaining(String steamId);

    // Live (or frozen-while-stopped) roster: friends / trusted / officers not
    // yet sticky, and wipe-auth viewers who only see the dashboard while on
    // this team. Covered by the teamSteamIds index. canView filters the rest.
    List<RustPlusBot> findByTeamSteamIdsContaining(String steamId);

}
