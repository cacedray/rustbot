package nrck.rustplusBackend.service;

import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.UsrDetails;
import nrck.rustplusBackend.model.FCMCredentials;
import nrck.rustplusBackend.model.RustPlusCredentials;
import nrck.rustplusBackend.model.RustPlusCredentialsStatus;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.RustPlusCredentialsRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.bson.types.ObjectId;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestClientException;
import org.springframework.web.client.RestTemplate;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

@Service
public class UserService {

    private static final Logger log = LoggerFactory.getLogger(UserService.class);

    /** Minimum gap between FCM listener starts during a restore — see restoreFCMListeners. */
    private static final long FCM_RESTORE_STAGGER_MS = 250;

    private final BackendConfig.BotConfig botConfig;
    private final RestTemplate restTemplate;
    private final UserRepository userRepository;
    private final RustPlusCredentialsRepository rustPlusCredentialsRepository;
    private final CacheService cacheService;
    private final org.springframework.data.mongodb.core.MongoTemplate mongoTemplate;
    private final RestoreExecutor restoreExecutor;
    private final RustPlusTokens rustPlusTokens;
    /**
     * Whether this stack may open FCM connections <em>on its own initiative</em>
     * — true on prod (alerts are the product), false on dev, whose database is a
     * COPY of prod's. Constructor-injected with a default so existing tests and
     * any non-Spring construction keep prod's behaviour.
     *
     * <p>It gates the AUTOMATIC paths only: {@link #restoreFCMListeners} (which
     * runs on every node-bot reconnect, with no human behind it) and the
     * implicit starts inside {@link #uploadCredentials} and
     * {@link #linkRustPlus}. It deliberately does NOT gate
     * {@link #startFCMListener}, the settings toggle: that is a person asking
     * for a listener, which is exactly what a manual-only stack is for. The
     * distinction is the whole design — "do not connect by yourself", not "FCM
     * is off here".
     *
     * <p>Originally this only supplied the fallback for a never-set
     * {@code User.fcmListening} ({@link User#wantsFcmListener}), on the theory
     * that a dev stack would only ever have fresh, explicitly-opted-in users.
     * That assumption broke live 2026-07-30: dev's Mongo holds a copy of prod's
     * real user docs, where {@code fcmListening} is already persisted
     * {@code true} for real accounts — not unset — so the fallback was never
     * consulted and every start path opened a live listener anyway, on the SAME
     * credentials as prod's already-running one. Facepunch keys push
     * registration by (Steam account, DeviceId); the two listeners fought over
     * it and prod's four users lost their push. The fix for that overshot and
     * also 403'd the manual toggle, which was never the intent; the automatic
     * paths below are what had to stop.
     */
    private final boolean fcmListenByDefault;

    public UserService(BackendConfig.BotConfig botConfig, RestTemplate restTemplate, UserRepository userRepository, RustPlusCredentialsRepository rustPlusCredentialsRepository, CacheService cacheService, RestoreExecutor restoreExecutor,
                       org.springframework.data.mongodb.core.MongoTemplate mongoTemplate,
                       @Value("${app.fcm-listen-by-default:true}") boolean fcmListenByDefault,
                       RustPlusTokens rustPlusTokens) {
        this.rustPlusTokens = rustPlusTokens;
        this.mongoTemplate = mongoTemplate;
        this.fcmListenByDefault = fcmListenByDefault;
        this.restoreExecutor = restoreExecutor;
        this.botConfig = botConfig;
        this.restTemplate = restTemplate;
        this.userRepository = userRepository;
        this.rustPlusCredentialsRepository = rustPlusCredentialsRepository;
        this.cacheService = cacheService;
    }

    public ResponseEntity<String> uploadCredentials(Authentication authentication, RustPlusCredentials credentials) {
        UsrDetails usrDetails = (UsrDetails) authentication.getPrincipal();
        // Validate BEFORE writing anything. This endpoint took an unvalidated
        // blob, saved it, repointed credId at it, set fcmListening=true, DELETED
        // the user's previous (working) credentials document, and only then built
        // an FCMCredentials — which walks four dereferences deep and threw NPE.
        // So `POST /user/upCred {}` — which is what a truncated config.json
        // upload looks like — left the account with its real credentials gone,
        // credId pointing at junk, the UI still reporting linked=true, the
        // settings toggle 500ing forever, and every listener-restore pass
        // throwing for that user. Their raid alarms were dead and the blob that
        // could have restored them was deleted. linkRustPlus validates the same
        // shape, which is what makes this an omission rather than a design.
        if (!FCMCredentials.isUsable(credentials)) {
            return ResponseEntity.badRequest()
                    .body("That file is not a Rust+ credentials file - fcm_credentials.gcm is missing "
                            + "androidId or securityToken. Nothing was changed.");
        }
        String credId = new ObjectId().toString();
        credentials.setId(credId);
        // Server-managed fields are never taken from a client body.
        credentials.setAuthTokenRefreshedAt(null);
        credentials.setAuthTokenRejectedAt(null);
        // An upload is whatever the user typed: its token is unverified (nothing
        // signed it that this backend can check, and Facepunch never saw it on
        // this path), and its registration was made by some other tool under THAT
        // tool's push DeviceId. Marked so that nothing ever uses it for the relay
        // or a refresh (RustPlusTokens.usableOnStack). It still feeds the FCM
        // listener, which is all an upload was ever for.
        credentials.setDevice_id(RustPlusTokens.UPLOADED_DEVICE_ID);
        rustPlusCredentialsRepository.save(credentials);
        return userRepository.findById(usrDetails.usrId()).map(user -> {
            String previousCredId = user.getCredId();
            user.setCredId(credId);
            // Fresh credentials imply the user wants alerts: listener is always-on
            // unless they explicitly turn it off later. That's the PERSISTED
            // intent regardless of stack; whether it starts LIVE right now is
            // gated separately below (fcmListenByDefault is the stack-wide switch).
            user.setFcmListening(true);
            // Two fields, not the whole user document. A whole-document save
            // here is a full replace of a copy read before any of this ran, so
            // it can write back an `enabled` or `tokenVersion` an admin changed
            // in the meantime and quietly undo a ban.
            setUserFields(user, "credId", credId, "fcmListening", true);
            discardSupersededCredentials(previousCredId, credId);
            if (fcmListenByDefault) {
                restartFCMListenerOnNode(user.getId(), credentials);
            }
            // Deliberately NOT handed to node-bot (POST /user/authToken): an
            // uploaded token is unverified, and node would dial Facepunch with it.
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build());
    }

    /** See LinkAttemptLimiter. */
    private final LinkAttemptLimiter linkAttempts = new LinkAttemptLimiter();

    /** The clock, overridable so a test can walk the link limit's hour without sleeping. */
    long now() {
        return System.currentTimeMillis();
    }

    /**
     * Targeted {@code $set} of one or two fields on a user document. Pass a null
     * second field name to set only the first.
     */
    private void setUserFields(User user, String field, Object value, String field2, Object value2) {
        org.springframework.data.mongodb.core.query.Update update =
                new org.springframework.data.mongodb.core.query.Update().set(field, value);
        if (field2 != null) update.set(field2, value2);
        mongoTemplate.updateFirst(
                org.springframework.data.mongodb.core.query.Query.query(
                        org.springframework.data.mongodb.core.query.Criteria.where("_id").is(user.getId())),
                update,
                User.class);
    }

    /**
     * Delete the credentials document a re-link just replaced.
     *
     * <p>Without this, every re-link left its predecessor behind forever: a new
     * document was written and {@code credId} repointed, and the old one — holding
     * a live Rust+ auth token in plain text — became unreferenced. Unreferenced
     * matters more than the disk: nothing can find those documents afterwards, so
     * no cleanup and no account-deletion cascade can ever reach them. Re-linking is
     * a routine thing users do.
     *
     * <p>Called AFTER the user document is saved, so a failure here leaves a
     * harmless orphan rather than a user pointing at a document that is gone.
     */
    private void discardSupersededCredentials(String previousCredId, String newCredId) {
        if (previousCredId == null || previousCredId.equals(newCredId)) return;
        try {
            rustPlusCredentialsRepository.deleteById(previousCredId);
            log.info("deleted superseded credentials document {}", previousCredId);
        } catch (RuntimeException e) {
            log.warn("could not delete superseded credentials {}: {}", previousCredId, e.getMessage());
        }
    }

    /**
     * Self-serve replacement for the manual config.json upload: takes the Rust+ auth
     * token captured by the dashboard's Steam-login popup, has the node-bot run the
     * full fcm-register (FCM device + Expo token + Rust Companion API), stores the
     * returned credentials for this user and (re)starts their FCM listener.
     *
     * <p>The linked Steam account must be the one the user signs in with (review
     * 2026-11-07). The relay only ever uses a token whose claimed steamId is the
     * owner's OpenID-verified Steam id, so a link from another Steam account would
     * be a listener and a stored token that no bot can use, and a stored token for
     * an account the user never proved they own.
     */
    public ResponseEntity<String> linkRustPlus(Authentication authentication, String authToken) {
        UsrDetails usrDetails = (UsrDetails) authentication.getPrincipal();
        if (authToken == null || authToken.isBlank()) {
            return ResponseEntity.badRequest().body("authToken required");
        }
        User user = userRepository.findById(usrDetails.usrId()).orElse(null);
        if (user == null) return ResponseEntity.status(HttpStatus.NOT_FOUND).build();
        String verifiedSteam = user.getSteamId() == null || user.getSteamId().isBlank()
                ? null : user.getSteamId().trim();
        if (verifiedSteam == null) {
            // Checked BEFORE node-bot is asked to register anything: without a
            // Steam login there is nothing the result could ever be matched to.
            log.info("Rust+ link refused for {}: the account has no Steam login", usrDetails.getUsername());
            return ResponseEntity.status(HttpStatus.CONFLICT).body(LINK_NEEDS_STEAM_LOGIN);
        }
        // The token the browser captured names its Steam account in a readable
        // claim, and Facepunch hands back a token for the same account. Checking it
        // HERE, before node-bot runs push/register, matters: that call registers the
        // account's pushes to a fresh Expo token under this stack's shared device id,
        // which REPLACES the registration of whoever really owns that Steam account on
        // this stack. A mismatch refused only afterwards would already have silently
        // taken that owner's raid alarms and pairings away (review 2026-11-07). An
        // unreadable token is refused here too, so junk never reaches Facepunch.
        String claimedSteam = RustPlusAuthToken.steamIdOf(authToken);
        if (!verifiedSteam.equals(claimedSteam)) {
            log.warn("Rust+ link refused for {} before any registration: the captured token is for {} , "
                            + "not the Steam account they sign in with ({})", usrDetails.getUsername(),
                    claimedSteam == null ? "an unreadable token" : claimedSteam, verifiedSteam);
            return ResponseEntity.status(HttpStatus.CONFLICT).body(LINK_STEAM_MISMATCH);
        }
        long waitMs = linkAttempts.tryAcquire(usrDetails.usrId(), now());
        if (waitMs > 0) {
            long minutes = Math.max(1, (waitMs + 59_999) / 60_000);
            log.warn("Rust+ link refused for {}: {} attempts in the last hour", usrDetails.getUsername(),
                    LinkAttemptLimiter.MAX_ATTEMPTS);
            return ResponseEntity.status(HttpStatus.TOO_MANY_REQUESTS)
                    .header(org.springframework.http.HttpHeaders.RETRY_AFTER, String.valueOf((waitMs + 999) / 1000))
                    .body("Too many attempts to link Rust+. Try again in " + minutes
                            + (minutes == 1 ? " minute." : " minutes."));
        }

        RustPlusCredentials credentials;
        try {
            // userId rides along so node-bot can count Facepunch's 4xx/429 on this
            // path toward its relay gate as pseudo-bot link:<userId>.
            java.util.Map<String, Object> register = new java.util.HashMap<>();
            register.put("authToken", authToken);
            register.put("userId", usrDetails.usrId());
            credentials = restTemplate.postForObject(botConfig.REST_URL() + "/user" + "/fcmRegister",
                    register, RustPlusCredentials.class);
        } catch (RestClientException e) {
            return ResponseEntity.status(HttpStatus.BAD_GATEWAY).body("registration with Rust+ failed");
        }
        if (credentials == null || credentials.getFcm_credentials() == null
                || credentials.getFcm_credentials().getGcm() == null) {
            return ResponseEntity.status(HttpStatus.BAD_GATEWAY).body("registration with Rust+ failed");
        }
        String linkedSteam = RustPlusAuthToken.steamIdOf(credentials.getRustplus_auth_token());
        if (!verifiedSteam.equals(linkedSteam)) {
            // Nothing is saved and no listener starts. node-bot has already
            // registered the device with Facepunch by now; a registration nobody
            // listens on is inert, but it exists, so say so.
            log.warn("Rust+ link refused for {}: the linked Steam account ({}) is not the one they sign in "
                            + "with ({}). Not saved, no listener; node-bot's Facepunch registration for it "
                            + "stays behind unused.", usrDetails.getUsername(),
                    linkedSteam == null ? "unreadable token" : linkedSteam, verifiedSteam);
            return ResponseEntity.status(HttpStatus.CONFLICT).body(LINK_STEAM_MISMATCH);
        }

        String credId = new ObjectId().toString();
        credentials.setId(credId);
        // node-bot's blob carries device_id (the FCM_DEVICE_ID it registered under)
        // and the token Facepunch handed back from push/register. The refresh
        // bookkeeping starts clean on a new link.
        credentials.setAuthTokenRefreshedAt(null);
        credentials.setAuthTokenRejectedAt(null);
        rustPlusCredentialsRepository.save(credentials);
        String previousCredId = user.getCredId();
        user.setCredId(credId);
        // Linking (or re-linking) means the user wants alerts — on prod.
        // On a stack that defaults to off (test/dev), linking must NOT start a
        // listener either: its credentials are prod's, so an automatic
        // listener here is exactly the contention the opt-in prevents.
        // (The persisted flag alone used to be the only guard here, but
        // restartFCMListenerOnNode below was called unconditionally — see
        // the fcmListenByDefault field doc. Fixed 2026-07-30.)
        user.setFcmListening(fcmListenByDefault);
        setUserFields(user, "credId", credId, "fcmListening", fcmListenByDefault);
        discardSupersededCredentials(previousCredId, credId);
        if (fcmListenByDefault) {
            restartFCMListenerOnNode(user.getId(), credentials);
        }
        // Not gated on fcmListenByDefault: this is no listener and no
        // registration, only the token node-bot's relay bots for this Steam
        // account need to dial (contract section 7). Bots waiting in
        // relink_needed resume on it. Safe to hand over: Facepunch accepted
        // this token in push/register a moment ago (an upload never is).
        rustPlusTokens.pushToNode(user, credentials.getRustplus_auth_token());
        return ResponseEntity.ok("success");
    }

    static final String LINK_NEEDS_STEAM_LOGIN =
            "Sign in with Steam first, then link Rust+ with the same Steam account.";
    static final String LINK_STEAM_MISMATCH =
            "Link Rust+ with the same Steam account you use to sign in to Rustbot.";

    /**
     * {@code GET /user/rustplusLink}: the state of this account's Rust+ link as
     * the dashboard needs it to say "link again" before a bot goes quiet:
     * {@code {linked, steamId, issuedAt, expiresAt, refreshedAt, rejected, reason}},
     * epoch ms. {@code rejected} is true when Facepunch refused the stored token
     * and nothing newer has been linked or refreshed since. {@code reason} says why
     * the relay cannot use this account's link (see {@link #linkStatus}). Never
     * the token itself (see RustPlusCredentialsStatus for why).
     */
    public ResponseEntity<Map<String, Object>> rustplusLink(Authentication authentication) {
        UsrDetails usrDetails = (UsrDetails) authentication.getPrincipal();
        User user = userRepository.findById(usrDetails.usrId()).orElse(null);
        RustPlusCredentials credentials = user == null || user.getCredId() == null ? null
                : rustPlusCredentialsRepository.findById(user.getCredId()).orElse(null);
        return ResponseEntity.ok(linkStatus(user, credentials, now()));
    }

    /**
     * Pure: the {@code /user/rustplusLink} body. {@code reason}, first match wins:
     * <ul>
     *   <li>{@code no_steam_login}: the account has no Steam login, so no token
     *       can ever be matched to it (also when nothing is linked yet: it is
     *       what a link attempt would answer);</li>
     *   <li>{@code steam_mismatch}: the linked token belongs to another Steam
     *       account than the one they sign in with (links from before that was
     *       checked);</li>
     *   <li>{@code rejected}: Facepunch refused the token;</li>
     *   <li>{@code expired}: past its {@code exp}, or unreadable;</li>
     *   <li>null: usable, or simply not linked yet.</li>
     * </ul>
     */
    static Map<String, Object> linkStatus(User user, RustPlusCredentials credentials, long nowMs) {
        Map<String, Object> out = new LinkedHashMap<>();
        RustPlusAuthToken claims = credentials == null ? null
                : RustPlusAuthToken.decode(credentials.getRustplus_auth_token()).orElse(null);
        Long refreshedAt = credentials == null ? null : credentials.getAuthTokenRefreshedAt();
        Long rejectedAt = credentials == null ? null : credentials.getAuthTokenRejectedAt();
        boolean rejected = rejectedAt != null
                && (claims == null || claims.rejectedBy(rejectedAt))
                && (refreshedAt == null || rejectedAt >= refreshedAt);
        out.put("linked", credentials != null);
        out.put("steamId", claims == null ? null : claims.steamId());
        out.put("issuedAt", claims == null ? null : claims.issuedAtMs());
        out.put("expiresAt", claims == null ? null : claims.expiresAtMs());
        out.put("refreshedAt", refreshedAt);
        out.put("rejected", rejected);
        String verified = user == null || user.getSteamId() == null || user.getSteamId().isBlank()
                ? null : user.getSteamId().trim();
        String reason = null;
        if (verified == null) {
            reason = "no_steam_login";
        } else if (credentials != null) {
            if (claims != null && !verified.equals(claims.steamId())) reason = "steam_mismatch";
            else if (rejected) reason = "rejected";
            else if (claims == null || !claims.isValidAt(nowMs)) reason = "expired";
        }
        out.put("reason", reason);
        return out;
    }

    /**
     * After a (re)link the node may hold a listener with STALE credentials, so push
     * an explicit "off" (tears down whatever runs for this user) followed by "on"
     * with the fresh ones. Failing here is non-fatal: linking succeeded and the
     * reconnect re-push (restoreFCMListeners) will bring the listener up later.
     */
    private void restartFCMListenerOnNode(String userId, RustPlusCredentials credentials) {
        try {
            restTemplate.postForObject(botConfig.REST_URL() + "/user" + "/fcmListen",
                    new FCMCredentials(credentials, userId, "off"), String.class);
            String res = restTemplate.postForObject(botConfig.REST_URL() + "/user" + "/fcmListen",
                    new FCMCredentials(credentials, userId, "on"), String.class);
            if (res != null && res.contains("on")) {
                cacheService.addFcmUser(userId);
            }
        } catch (RestClientException ignored) {
        }
    }

    /**
     * Settings toggle. Flips relative to the LIVE node state (that's what the UI
     * shows), pushes the explicit desired state to the node and persists it on the
     * user doc — the persisted flag is what restoreFCMListeners() re-asserts after
     * a node/backend restart.
     */
    public ResponseEntity<String> startFCMListener(Authentication authentication) {
        UsrDetails usrDetails = (UsrDetails) authentication.getPrincipal();

        return userRepository.findById(usrDetails.usrId()).map(user -> {
            if (user.getCredId() == null) return ResponseEntity.status(HttpStatus.NOT_FOUND).<String>build();
            return rustPlusCredentialsRepository.findById(user.getCredId()).map(credentials -> {
                // A stored document that predates the upload validation (or was
                // written by any other route) must not turn this toggle into a
                // permanent 500. Say what is wrong and what fixes it.
                if (!FCMCredentials.isUsable(credentials)) {
                    log.warn("user {} has an unusable credentials document {}", user.getUsername(), user.getCredId());
                    return ResponseEntity.badRequest()
                            .body("Your stored Rust+ credentials are incomplete - link Rust+ again to replace them.");
                }
                boolean turnOn = !currentlyListening(user);
                // Deliberately NOT gated on fcmListenByDefault. That flag stops
                // this stack opening listeners BY ITSELF; this is a human at the
                // settings toggle asking for one, which is the whole point of a
                // manual-only stack. It briefly answered 403 here, which made the
                // switch unusable on dev.
                FCMCredentials fcm = new FCMCredentials(credentials, user.getId(), turnOn ? "on" : "off");
                String res;
                try {
                    res = restTemplate.postForObject(botConfig.REST_URL() + "/user" + "/fcmListen", fcm, String.class);
                } catch (RestClientException e) {
                    return ResponseEntity.status(HttpStatus.BAD_GATEWAY).body("listener service unreachable");
                }
                user.setFcmListening(turnOn);
                // The read above is followed by up to TWO blocking HTTP calls to
                // node-bot, so this copy can be many seconds stale by now — the
                // widest lost-update window in the codebase.
                setUserFields(user, "fcmListening", turnOn, null, null);
                if (turnOn) {
                    cacheService.addFcmUser(user.getId());
                } else {
                    cacheService.removeFcmUser(user.getId());
                }
                return ResponseEntity.ok(res);
            }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build());
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build());
    }

    // Live listener state from the node when reachable (the toggle must flip what
    // the user sees), falling back to the persisted intent.
    private boolean currentlyListening(User user) {
        try {
            String live = restTemplate.getForObject(botConfig.REST_URL() + "/user" + "/getFCMState?userId=" + user.getId(), String.class);
            if (live != null) return live.contains("on");
        } catch (RestClientException ignored) {
        }
        return user.wantsFcmListener(fcmListenByDefault);
    }

    /**
     * Re-assert every user's persisted listener state on the node. Called on every
     * node-bot (re)connect: a node restart loses all in-memory listeners, and the
     * always-on contract says they come back without any user action. Explicit
     * "on" is idempotent — an already-running listener is left alone.
     */
    public void restoreFCMListeners() {
        // The actual incident path (2026-07-30): this runs on EVERY node-bot
        // (re)connect, including a plain container restart with no human
        // intent behind it. wantsFcmListener()'s per-user fallback only fires
        // for a NEVER-SET flag, so on a stack whose database is a copy of
        // prod's — where real users already have fcmListening=true persisted
        // — it iterated straight past the "off by default" intent and
        // reconnected four real listeners, knocking prod's off the same push
        // registration. This is the actual stack-wide kill switch: false
        // means skip the pass entirely, no per-user exceptions.
        if (!fcmListenByDefault) {
            log.info("FCM listener restore skipped: disabled on this stack (app.fcm-listen-by-default=false)");
            return;
        }
        // Fanned out with bounded concurrency. This was a sequential HTTP POST per
        // user on one thread, so a single unresponsive connect held up every tenant
        // queued behind it — the mechanism behind "one hanging FCM connect stalls
        // all remaining tenants". The reads stay on this thread; only the calls
        // that can block go to the pool.
        List<Runnable> tasks = new ArrayList<>();
        userRepository.findAll().forEach(user -> {
            if (user.getCredId() == null || !user.wantsFcmListener(fcmListenByDefault)) return;
            rustPlusCredentialsRepository.findById(user.getCredId()).ifPresent(credentials -> {
                // One malformed document used to throw NPE out of the task and
                // into the executor, from inside a loop over EVERY user.
                if (!FCMCredentials.isUsable(credentials)) {
                    log.warn("skipping FCM restore for {}: credentials document {} is incomplete",
                            user.getUsername(), user.getCredId());
                    return;
                }
                tasks.add(() -> {
                    try {
                        restTemplate.postForObject(botConfig.REST_URL() + "/user" + "/fcmListen",
                                new FCMCredentials(credentials, user.getId(), "on"), String.class);
                        cacheService.addFcmUser(user.getId());
                    } catch (RestClientException e) {
                        log.warn("FCM listener restore failed for {}: {}", user.getUsername(), e.getMessage());
                    }
                });
            });
        });
        // Paced, unlike the bot restore. Every task here ends in node-bot opening
        // a fresh MCS socket to mtalk.google.com for one more account, and on a
        // node-bot restart that is EVERY user at once from a single IP — the
        // listener path is a raw TLS socket, so there is no 429 to read, just a
        // refused connection and a listener that quietly is not there.
        //
        // push-receiver then retries linearly with NO jitter (1s, 2s, ... capped
        // at 15s), so a burst that gets throttled stays synchronised while it
        // recovers. Spacing the starts is what stops a deploy from looking like
        // an attack, and it de-synchronises those retry ladders as a side effect
        // because each client's clock runs from its own connect.
        //
        // 250ms: invisible at today's 8 listeners (~2s), ~50s at 200, and still
        // inside the 5-minute pass ceiling well past that. It does NOT help when
        // every socket drops at the same instant (a real outage) — that needs
        // jitter inside the library's retry, which is a patched dependency and a
        // decision for the day it actually happens.
        restoreExecutor.runAll("FCM listener", tasks, FCM_RESTORE_STAGGER_MS);
    }

    /**
     * Linked-state only — never the credentials themselves. See
     * {@link RustPlusCredentialsStatus} for why.
     *
     * <p>Also no longer 500s on a user who has never linked: {@code getCredId()}
     * is null for them, and passing null to {@code findById} threw.
     */
    public ResponseEntity<RustPlusCredentialsStatus> getFcmCred(Authentication authentication) {
        UsrDetails usrDetails = (UsrDetails) authentication.getPrincipal();

        return userRepository.findById(usrDetails.usrId())
                .filter(user -> user.getCredId() != null)
                .flatMap(user -> rustPlusCredentialsRepository.findById(user.getCredId()))
                .map(credentials -> ResponseEntity.ok(RustPlusCredentialsStatus.of(credentials)))
                .orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build());
    }

    public ResponseEntity<String> getFCMListeningState(Authentication authentication) {
        UsrDetails usrDetails = (UsrDetails) authentication.getPrincipal();

        String res = restTemplate.getForObject(botConfig.REST_URL() + "/user" + "/getFCMState?userId=" + usrDetails.getId(), String.class);
        return ResponseEntity.ok(res);
    }

}
