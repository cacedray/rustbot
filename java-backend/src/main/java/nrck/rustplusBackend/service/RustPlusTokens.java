package nrck.rustplusBackend.service;

import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.model.RustPlusCredentials;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.RustPlusCredentialsRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestClientException;
import org.springframework.web.client.RestTemplate;

import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * The account tokens the relay authenticates with: which stored token a bot
 * dials with, handing a fresh one to node-bot, and recording the ones the relay
 * refused.
 *
 * <p>A relay socket authenticates with the Steam companion token of the account
 * in the bot's {@code steam} field (the pairing's playerId), not with anything
 * on the bot document. The backend holds the credentials, so it picks the token
 * and sends it along with {@code /bots/start} as a transient {@code authToken};
 * it is never written to the bot document and never logged.
 *
 * <h2>Why the choice is this narrow</h2>
 * The token's claims are NOT signed by anything this backend can check: its
 * {@code steamId} is whatever the JSON says. And {@code POST /user/upCred} stores
 * whatever a user uploads. Together, any wider rule (a shared user's token, or
 * "anyone's token for this Steam id") let one user make node-bot dial the relay
 * with ANOTHER user's real token, or hand node-bot a forged one (review
 * 2026-11-07). So a token is used only when it is the bot OWNER's own, came from
 * the link flow on THIS stack (Facepunch accepted it in push/register), and its
 * claimed steamId is both the owner's OpenID-verified Steam id and the bot's
 * {@code steam}.
 */
@Service
public class RustPlusTokens {

    private static final Logger log = LoggerFactory.getLogger(RustPlusTokens.class);

    /** What an absent {@code device_id} means: documents from before the field were all prod's. */
    public static final String LEGACY_DEVICE_ID = "rustplus-mono";
    /** Set on {@code POST /user/upCred} documents; never usable for the relay or a refresh. */
    public static final String UPLOADED_DEVICE_ID = "uploaded-config";

    private final UserRepository userRepository;
    private final RustPlusCredentialsRepository credentialsRepository;
    private final RestTemplate restTemplate;
    private final BackendConfig.BotConfig botConfig;
    private final MongoTemplate mongoTemplate;
    private final BotRepository botRepository;
    private final String stackDeviceId;

    public RustPlusTokens(UserRepository userRepository, RustPlusCredentialsRepository credentialsRepository,
                          RestTemplate restTemplate, BackendConfig.BotConfig botConfig,
                          MongoTemplate mongoTemplate, BotRepository botRepository,
                          @Value("${app.fcm-device-id:" + LEGACY_DEVICE_ID + "}") String stackDeviceId) {
        this.botRepository = botRepository;
        this.userRepository = userRepository;
        this.credentialsRepository = credentialsRepository;
        this.restTemplate = restTemplate;
        this.botConfig = botConfig;
        this.mongoTemplate = mongoTemplate;
        this.stackDeviceId = stackDeviceId == null || stackDeviceId.isBlank() ? LEGACY_DEVICE_ID : stackDeviceId.trim();
    }

    long now() {
        return System.currentTimeMillis();
    }

    /** The push DeviceId a credentials document was registered under; absent means prod's. */
    public static String deviceIdOf(RustPlusCredentials c) {
        String id = c == null ? null : c.getDevice_id();
        return id == null || id.isBlank() ? LEGACY_DEVICE_ID : id.trim();
    }

    /**
     * Whether {@code c} may be used on the stack whose device id is
     * {@code stackDeviceId}, for the relay or for a refresh. dev's Mongo holds
     * copies of prod's credentials; those were registered under prod's device id
     * and must never be used from dev. Uploaded documents are never usable.
     */
    public static boolean usableOnStack(RustPlusCredentials c, String stackDeviceId) {
        if (c == null || UPLOADED_DEVICE_ID.equals(c.getDevice_id())) return false;
        return deviceIdOf(c).equals(stackDeviceId);
    }

    /**
     * Stricter than {@link #usableOnStack}, for the weekly refresh: the
     * {@code device_id} must be PRESENT and equal this stack's. A refresh
     * RE-REGISTERS the expo token with Facepunch under this stack's DeviceId, so
     * it needs proof of which DeviceId the registration was made under. A
     * document without the field predates this release: a link on prod
     * ("rustplus-mono") or a config.json upload registered by the rustplus.js
     * CLI under "rustplus.js". Re-registering the latter under "rustplus-mono"
     * would make Facepunch deliver every push for that account twice. Such users
     * link again once; that is accepted (review 2026-11-07).
     */
    public static boolean refreshableOnStack(RustPlusCredentials c, String stackDeviceId) {
        if (c == null || c.getDevice_id() == null || c.getDevice_id().isBlank()) return false;
        if (UPLOADED_DEVICE_ID.equals(c.getDevice_id())) return false;
        return c.getDevice_id().trim().equals(stackDeviceId);
    }

    /**
     * The token {@code /bots/start} sends for {@code bot}, or null. Only the
     * OWNER's own credentials ({@code user.credId}), and only when every one of
     * these holds:
     * <ul>
     *   <li>registered under this stack's device id, and not an upload;</li>
     *   <li>the token's steamId claim equals the owner's OpenID-verified
     *       {@code user.steamId} AND the bot's {@code steam};</li>
     *   <li>unexpired, and no {@code authTokenRejectedAt}.</li>
     * </ul>
     * Null makes node-bot report {@code relink_needed} without dialing: the right
     * outcome for all of the above, and a token Facepunch refused never reaches
     * Facepunch again (each such dial counts toward the relay gate).
     */
    public String tokenFor(RustPlusBot bot) {
        if (bot == null || bot.getOwnerId() == null) return null;
        User owner = userRepository.findById(bot.getOwnerId()).orElse(null);
        if (owner == null || owner.getCredId() == null) return null;
        RustPlusCredentials credentials = credentialsRepository.findById(owner.getCredId()).orElse(null);
        return usableToken(bot, owner, credentials, stackDeviceId, now());
    }

    /** Pure: the whole rule of {@link #tokenFor}, testable without repositories. */
    static String usableToken(RustPlusBot bot, User owner, RustPlusCredentials c, String stackDeviceId, long nowMs) {
        if (bot == null || owner == null || c == null) return null;
        String verifiedSteam = blankToNull(owner.getSteamId());
        String botSteam = blankToNull(bot.getSteam());
        if (verifiedSteam == null || botSteam == null || !verifiedSteam.equals(botSteam)) return null;
        if (!usableOnStack(c, stackDeviceId)) return null;
        if (c.getAuthTokenRejectedAt() != null || c.getRustplus_auth_token() == null) return null;
        RustPlusAuthToken claims = RustPlusAuthToken.decode(c.getRustplus_auth_token()).orElse(null);
        if (claims == null || !verifiedSteam.equals(claims.steamId()) || !claims.isValidAt(nowMs)) return null;
        return c.getRustplus_auth_token();
    }

    private static String blankToNull(String s) {
        return s == null || s.isBlank() ? null : s.trim();
    }

    /**
     * Whether {@code steamId} is this dashboard account's own Steam account: the
     * OpenID-verified one it logs in with, and nothing else. A token's steamId
     * claim is unsigned and an upload can say anything, so it is never consulted.
     */
    public boolean isOwnSteamAccount(String userId, String steamId) {
        if (userId == null || steamId == null || steamId.isBlank()) return false;
        return userRepository.findById(userId)
                .map(User::getSteamId)
                .map(verified -> verified.equals(steamId.trim()))
                .orElse(false);
    }

    /**
     * node-bot reports that the relay answered 403 for a token it believed valid
     * ({@code POST /system/authTokenRejected {steamId, iss, status}}): stamp
     * {@code authTokenRejectedAt} on every credentials document a user points at
     * whose stored token is THAT token, identified by its steamId and its
     * {@code iss} claim (epoch seconds).
     *
     * <p>The iss is the whole point. A token with another iss is a newer link or
     * refresh, and a stale report about its predecessor must not mark it. Already
     * marked documents keep their first stamp. The update itself repeats both
     * conditions (still unmarked, still this token), so a refresh or re-link that
     * lands between the read and the write is not marked either.
     *
     * @return how many documents were marked
     */
    public int markRejected(String steamId, long issSec, int status) {
        List<String> credIds = userRepository.findAll().stream()
                .map(User::getCredId).filter(Objects::nonNull).distinct().toList();
        List<RustPlusCredentials> credentials = credIds.isEmpty() ? List.of()
                : credentialsRepository.findAllById(credIds);
        long now = now();
        int marked = 0;
        for (RustPlusCredentials c : credentials) {
            if (!isTheRefusedToken(c, steamId, issSec)) continue;
            mongoTemplate.updateFirst(
                    Query.query(Criteria.where("_id").is(c.getId())
                            .and("authTokenRejectedAt").is(null)
                            .and("rustplus_auth_token").is(c.getRustplus_auth_token())),
                    new Update().set("authTokenRejectedAt", now),
                    RustPlusCredentials.class);
            marked++;
        }
        // steamId and iss identify the token without being it; the token is never logged.
        log.warn("relay refused the Rust+ account token of steam {} (iss {}, HTTP {}): {} credentials "
                + "document(s) marked, the user must link Rust+ again", steamId, issSec, status, marked);
        return marked;
    }

    /** Pure: is {@code c} an unmarked document holding the token with this steamId and iss? */
    static boolean isTheRefusedToken(RustPlusCredentials c, String steamId, long issSec) {
        if (c == null || c.getId() == null || c.getAuthTokenRejectedAt() != null) return false;
        RustPlusAuthToken claims = RustPlusAuthToken.decode(c.getRustplus_auth_token()).orElse(null);
        return claims != null && steamId.equals(claims.steamId())
                && claims.issuedAtSec() != null && claims.issuedAtSec() == issSec;
    }

    /**
     * Hand node-bot a fresh account token for exactly the bots that may use it:
     * {@code POST /user/authToken {token, botIds}}. ONLY for tokens Facepunch has
     * just accepted (a link-flow result from node-bot's push/register, or a
     * refresh result), never an uploaded one. Skipped when no bot qualifies.
     * Best-effort: the next {@code /bots/start} carries the token anyway.
     *
     * @return the bot ids it was sent for (empty when skipped)
     */
    public List<String> pushToNode(User user, String token) {
        if (user == null || token == null || token.isBlank()) return List.of();
        List<String> botIds;
        try {
            botIds = botIdsFor(user, token, botRepository.findByOwnerId(user.getId()));
        } catch (RuntimeException e) {
            log.warn("could not resolve the bots of user {} for a new Rust+ token: {}", user.getId(), e.getMessage());
            return List.of();
        }
        if (botIds.isEmpty()) return botIds;
        try {
            restTemplate.postForObject(botConfig.REST_URL() + "/user/authToken",
                    Map.of("token", token, "botIds", botIds), String.class);
        } catch (RestClientException e) {
            // The message is node's status line and body, never the token.
            log.warn("handing node-bot a new Rust+ account token failed: {}", e.getMessage());
        }
        return botIds;
    }

    /**
     * Pure: which of {@code owned} may take {@code token}. The user's OWN running
     * bots whose {@code steam} is the token's steamId claim, and only when that
     * claim is the user's OpenID-verified Steam id (the same rule as
     * {@link #usableToken}: a bot shared with them, or a token claiming someone
     * else's account, gets nothing).
     */
    static List<String> botIdsFor(User user, String token, List<RustPlusBot> owned) {
        String verified = blankToNull(user == null ? null : user.getSteamId());
        String claim = RustPlusAuthToken.steamIdOf(token);
        if (verified == null || claim == null || !verified.equals(claim) || owned == null) return List.of();
        return owned.stream()
                .filter(RustPlusBot::isRunning)
                .filter(b -> user.getId() != null && user.getId().equals(b.getOwnerId()))
                .filter(b -> claim.equals(blankToNull(b.getSteam())))
                .map(RustPlusBot::getId)
                .filter(Objects::nonNull)
                .toList();
    }
}
