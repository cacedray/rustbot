package nrck.rustplusBackend.service;

import com.fasterxml.jackson.databind.JsonNode;
import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.model.RustPlusCredentials;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.RustPlusCredentialsRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.web.client.HttpStatusCodeException;
import org.springframework.web.client.RestClientException;
import org.springframework.web.client.RestTemplate;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * Keeps every linked account's Rust+ token fresh, once a week
 * (docs/rustplus-relay.md section 6).
 *
 * <p>Relay sockets authenticate with the account's 14-day companion token. Before
 * the relay nothing renewed it: a user's token simply expired two weeks after
 * they linked, which did not matter while bots dialed game servers directly.
 * Re-registering with Facepunch ({@code push/register}) answers with a fresh
 * 14-day token, so node-bot does that on request and this pass asks it to, for
 * each account whose token is a week old.
 *
 * <p>Deliberately conservative, because every call reaches
 * companion-rust.facepunch.com and counts toward node-bot's relay gate:
 * <ul>
 *   <li>one daily pass, accounts refreshed one at a time, {@value #GAP_MS} ms apart;</li>
 *   <li>only tokens that are still valid and carry no {@code authTokenRejectedAt};
 *       an expired or refused token needs the user to link again, and asking
 *       Facepunch anyway is exactly the call pattern that trips the gate;</li>
 *   <li>only documents whose device_id is present and is this stack's, never
 *       an upload, never one from before device_id existed (see
 *       {@link RustPlusTokens#refreshableOnStack});</li>
 *   <li>only documents a user's {@code credId} points at: orphans from old
 *       re-links still hold old expo tokens, and re-registering one would take the
 *       account's pushes away from its current listener;</li>
 *   <li>per Steam account, only the most recently registered document (two
 *       dashboard accounts linked to one Steam account share one registration,
 *       and the last one registered owns it);</li>
 *   <li>a 429 or a closed gate ends the pass at once. Only a 403 marks the
 *       credentials refused: a 429 says nothing about the token.</li>
 * </ul>
 */
@Component
public class RustPlusTokenRefresher {

    private static final Logger log = LoggerFactory.getLogger(RustPlusTokenRefresher.class);

    static final long GAP_MS = 2_000;
    static final long DAY_MS = 24L * 60 * 60 * 1000;

    private final UserRepository userRepository;
    private final RustPlusCredentialsRepository credentialsRepository;
    private final MongoTemplate mongoTemplate;
    private final RestTemplate restTemplate;
    private final BackendConfig.BotConfig botConfig;
    private final RustPlusTokens rustPlusTokens;

    @Value("${rustplus.token-refresh.enabled:true}")
    private boolean enabled = true;

    @Value("${rustplus.token-refresh.days:7}")
    private int refreshDays = 7;

    /**
     * This stack's push DeviceId (node-bot's FCM_DEVICE_ID). Only credentials
     * whose device_id is PRESENT and equal to it are refreshed
     * (RustPlusTokens.refreshableOnStack): dev's Mongo holds copies of prod's,
     * uploads are never refreshed, and documents from before the field existed
     * cannot prove which DeviceId they were registered under. node-bot checks
     * the same thing and answers 409; this skips before the call.
     */
    @Value("${app.fcm-device-id:" + RustPlusTokens.LEGACY_DEVICE_ID + "}")
    private String stackDeviceId = RustPlusTokens.LEGACY_DEVICE_ID;

    public RustPlusTokenRefresher(UserRepository userRepository, RustPlusCredentialsRepository credentialsRepository,
                                  MongoTemplate mongoTemplate, RestTemplate restTemplate,
                                  BackendConfig.BotConfig botConfig, RustPlusTokens rustPlusTokens) {
        this.userRepository = userRepository;
        this.credentialsRepository = credentialsRepository;
        this.mongoTemplate = mongoTemplate;
        this.restTemplate = restTemplate;
        this.botConfig = botConfig;
        this.rustPlusTokens = rustPlusTokens;
    }

    long now() {
        return System.currentTimeMillis();
    }

    /** Overridable so a test does not sleep 2s per account. */
    void pause(long ms) throws InterruptedException {
        Thread.sleep(ms);
    }

    /** Once a day, 04:30 UTC: clear of both daily game-server restart windows. */
    @Scheduled(cron = "0 30 4 * * *", zone = "UTC")
    public void dailyPass() {
        if (!enabled) {
            log.debug("Rust+ token refresh disabled (rustplus.token-refresh.enabled=false)");
            return;
        }
        try {
            runPass();
        } catch (RuntimeException e) {
            log.error("Rust+ token refresh pass failed: {}", e.toString());
        }
    }

    /** What one refresh call came back as. */
    enum Outcome { REFRESHED, SKIPPED, REJECTED, FAILED, STOP }

    /** One pass. Package-private so a test can drive it directly. */
    Map<String, Outcome> runPass() {
        long now = now();
        List<User> users = userRepository.findAll();
        List<String> credIds = users.stream().map(User::getCredId).filter(Objects::nonNull).distinct().toList();
        List<RustPlusCredentials> credentials = credIds.isEmpty() ? List.of()
                : credentialsRepository.findAllById(credIds);
        List<RustPlusCredentials> due = selectDue(users, credentials, now, refreshDays, stackDeviceId);
        Map<String, Outcome> outcomes = new LinkedHashMap<>();
        if (due.isEmpty()) {
            log.info("Rust+ token refresh: nothing due ({} linked account(s))", credIds.size());
            return outcomes;
        }
        log.info("Rust+ token refresh: {} of {} linked account(s) due", due.size(), credIds.size());
        for (int i = 0; i < due.size(); i++) {
            if (i > 0) {
                try {
                    pause(GAP_MS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
            RustPlusCredentials c = due.get(i);
            List<User> owners = users.stream().filter(u -> c.getId().equals(u.getCredId())).toList();
            Outcome outcome = refreshOne(c, owners);
            outcomes.put(c.getId(), outcome);
            if (outcome == Outcome.STOP) break;
        }
        log.info("Rust+ token refresh done: {}", summarize(outcomes));
        return outcomes;
    }

    private static String summarize(Map<String, Outcome> outcomes) {
        Map<Outcome, Integer> counts = new LinkedHashMap<>();
        outcomes.values().forEach(o -> counts.merge(o, 1, Integer::sum));
        return counts.toString();
    }

    /**
     * Which credentials documents to refresh now, oldest registration first.
     * Pure: the whole policy in one testable place (see the class comment).
     */
    static List<RustPlusCredentials> selectDue(List<User> users, List<RustPlusCredentials> credentials,
                                               long nowMs, int refreshDays, String stackDeviceId) {
        java.util.Set<String> referenced = new java.util.HashSet<>();
        for (User u : users) if (u.getCredId() != null) referenced.add(u.getCredId());

        // steamId -> the eligible document with the newest registration
        Map<String, RustPlusCredentials> newestPerAccount = new HashMap<>();
        Map<String, Long> registeredAt = new HashMap<>();
        for (RustPlusCredentials c : credentials) {
            if (c == null || c.getId() == null || !referenced.contains(c.getId())) continue;
            if (!RustPlusTokens.refreshableOnStack(c, stackDeviceId)) continue;
            if (c.getExpo_push_token() == null || c.getExpo_push_token().isBlank()) continue;
            RustPlusAuthToken claims = RustPlusAuthToken.decode(c.getRustplus_auth_token()).orElse(null);
            if (claims == null || !claims.isValidAt(nowMs)) continue;
            if (c.getAuthTokenRejectedAt() != null) continue;
            Long last = lastRegistration(c, claims);
            if (last == null) continue;
            registeredAt.put(c.getId(), last);
            RustPlusCredentials incumbent = newestPerAccount.get(claims.steamId());
            if (incumbent == null || last > registeredAt.get(incumbent.getId())) {
                newestPerAccount.put(claims.steamId(), c);
            }
        }
        long threshold = Math.max(1, refreshDays) * DAY_MS;
        List<RustPlusCredentials> due = new ArrayList<>();
        for (RustPlusCredentials c : newestPerAccount.values()) {
            if (nowMs - registeredAt.get(c.getId()) >= threshold) due.add(c);
        }
        due.sort(Comparator.comparingLong((RustPlusCredentials c) -> registeredAt.get(c.getId()))
                .thenComparing(RustPlusCredentials::getId));
        return due;
    }

    /** The last refresh, else the token's own issue time. */
    static Long lastRegistration(RustPlusCredentials c, RustPlusAuthToken claims) {
        return c.getAuthTokenRefreshedAt() != null ? c.getAuthTokenRefreshedAt() : claims.issuedAtMs();
    }

    /**
     * One {@code POST /user/refreshAuthToken {authToken, expoPushToken, deviceId}}.
     * node-bot answers 200 {token} | 403 | 409 device_mismatch | 429 | 503 gate_closed.
     */
    Outcome refreshOne(RustPlusCredentials c, List<User> owners) {
        // A re-link during the pass deletes the document it replaced. Asking
        // Facepunch to re-register THAT one would re-register the old expo token
        // after the new link, and take the account's pushes away from it.
        if (!credentialsRepository.existsById(c.getId())) return Outcome.SKIPPED;
        String oldSteamId = RustPlusAuthToken.steamIdOf(c.getRustplus_auth_token());

        Map<String, Object> body = new HashMap<>();
        body.put("authToken", c.getRustplus_auth_token());
        body.put("expoPushToken", c.getExpo_push_token());
        body.put("deviceId", c.getDevice_id());
        JsonNode answer;
        try {
            answer = NodeJson.parse(restTemplate.postForObject(
                    botConfig.REST_URL() + "/user/refreshAuthToken", body, String.class));
        } catch (HttpStatusCodeException e) {
            return onRefusal(c, e.getStatusCode().value(), e.getResponseBodyAsString());
        } catch (RestClientException e) {
            // node-bot itself is not answering: every following call would fail
            // the same way. Tomorrow's pass tries again.
            log.warn("Rust+ token refresh stopped: node-bot unreachable ({})", e.getMessage());
            return Outcome.STOP;
        }

        String fresh = answer == null ? null : answer.path("token").asText(null);
        RustPlusAuthToken claims = RustPlusAuthToken.decode(fresh).orElse(null);
        if (claims == null || (oldSteamId != null && !oldSteamId.equals(claims.steamId()))) {
            // Never store something we cannot read, or a token for another account.
            log.warn("Rust+ token refresh for credentials {}: node answered without a usable token", c.getId());
            return Outcome.FAILED;
        }
        long now = now();
        mongoTemplate.updateFirst(Query.query(Criteria.where("_id").is(c.getId())),
                new Update()
                        .set("rustplus_auth_token", fresh)
                        .set("authTokenRefreshedAt", now)
                        .unset("authTokenRejectedAt"),
                RustPlusCredentials.class);
        // The bots of each user pointing at this document (normally one) that may
        // take the token; RustPlusTokens skips the call when there are none.
        for (User owner : owners) rustPlusTokens.pushToNode(owner, fresh);
        log.info("Rust+ token refreshed for credentials {} (valid until {})", c.getId(),
                java.time.Instant.ofEpochMilli(claims.expiresAtMs() == null ? 0 : claims.expiresAtMs()));
        return Outcome.REFRESHED;
    }

    private Outcome onRefusal(RustPlusCredentials c, int status, String responseBody) {
        switch (status) {
            case 409 -> {
                // device_mismatch: registered under another stack's device id
                // (dev's copy of prod's credentials). Silently not ours.
                log.debug("Rust+ token refresh skipped for credentials {}: {}", c.getId(), responseBody);
                return Outcome.SKIPPED;
            }
            case 503 -> {
                // gate_closed: node-bot sends nothing to Facepunch until an
                // operator re-arms the relay gate, so neither will the rest of
                // this pass.
                log.info("Rust+ token refresh stopped: node-bot answered 503 ({})", responseBody);
                return Outcome.STOP;
            }
            case 429 -> {
                // Rate limited: says nothing about the token, so nothing is
                // marked (tomorrow's pass tries again). But another call now is
                // how a second 429 lands inside the gate's window and trips it.
                log.warn("Rust+ token refresh stopped: Facepunch rate-limited credentials {} (429)", c.getId());
                return Outcome.STOP;
            }
            case 403 -> {
                markRejected(c);
                log.warn("Rust+ token refresh: Facepunch refused credentials {} (403), the user must link again",
                        c.getId());
                return Outcome.REJECTED;
            }
            default -> {
                log.warn("Rust+ token refresh for credentials {} failed: HTTP {} {}", c.getId(), status, responseBody);
                return Outcome.FAILED;
            }
        }
    }

    private void markRejected(RustPlusCredentials c) {
        mongoTemplate.updateFirst(Query.query(Criteria.where("_id").is(c.getId())),
                new Update().set("authTokenRejectedAt", now()),
                RustPlusCredentials.class);
    }
}
