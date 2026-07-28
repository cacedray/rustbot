package nrck.rustplusBackend.alert;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.RustPlusAppWebsocketConnector;
import nrck.rustplusBackend.repo.UserRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestTemplate;

import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * Watches the things that break quietly, and tells {@link AlertRouter} about them.
 *
 * <p>The motivating incident is on record: FCM push delivery was dead for two
 * days and was noticed because a person mentioned it. Nothing in the system was
 * down — the backend was healthy, the bots were connected, the dashboard worked.
 * Exactly one number was wrong (zero live push listeners) and nobody was looking
 * at it. Every check below is chosen on that basis: <i>what is silently wrong
 * while everything appears fine?</i>
 *
 * <h2>Grace periods are the whole design</h2>
 * Every condition has one, and they are not padding. The game servers restart
 * daily (~10:00 and ~14:05 UTC), which disconnects every bot on them for
 * minutes at a time — a monitor without a grace period would page for that every
 * single day, and a monitor that pages daily for a normal event is one nobody
 * reads by the end of the month. So a condition must persist before it is worth
 * anyone's attention, and the grace is sized per condition rather than globally:
 * a dead push listener at five minutes is a real outage, a disconnected bot at
 * five minutes is lunch.
 *
 * <p>Runs on its own daemon thread rather than Spring's scheduler: nothing else
 * in this application is scheduled, and a monitor that can be starved by
 * whatever gets scheduled next is not a monitor.
 */
@Component
public class HealthMonitor {

    private static final Logger log = LoggerFactory.getLogger(HealthMonitor.class);

    static final Duration INTERVAL = Duration.ofSeconds(60);

    // --- grace periods ------------------------------------------------------
    /** Long enough to ride out a node-bot redeploy without paging. */
    static final Duration GRACE_NODE = Duration.ofMinutes(3);
    /** Sized for the daily game-server restart, which drops every bot at once. */
    static final Duration GRACE_BOTS = Duration.ofMinutes(20);
    /** Push is either working or it is not; five minutes is already generous. */
    static final Duration GRACE_FCM = Duration.ofMinutes(5);
    static final Duration GRACE_DISCORD = Duration.ofMinutes(10);
    static final Duration GRACE_GATEWAY = Duration.ofMinutes(10);
    static final Duration GRACE_MONGO = Duration.ofMinutes(1);
    /** A muted chat is a user-visible fault, but servers do it during restarts. */
    static final Duration GRACE_CHAT_MUTE = Duration.ofMinutes(30);

    private final AlertRouter alerts;
    private final RustPlusAppWebsocketConnector connector;
    private final RestTemplate restTemplate;
    private final BackendConfig.BotConfig botConfig;
    private final UserRepository userRepository;
    private final ObjectMapper mapper = new ObjectMapper();

    @Value("${bm-gateway.url:}")
    private String bmGatewayUrl;

    @Value("${alert.monitor.enabled:true}")
    private boolean enabled = true;

    /** Must match UserService: it decides which "expected listeners" count is right. */
    @Value("${app.fcm-listen-by-default:true}")
    private boolean fcmListenByDefault = true;

    /** condition key -> when it was first seen bad (cleared when it goes good). */
    private final Map<String, Instant> pending = new ConcurrentHashMap<>();

    private ScheduledExecutorService scheduler;

    public HealthMonitor(AlertRouter alerts, RustPlusAppWebsocketConnector connector,
                         RestTemplate restTemplate, BackendConfig.BotConfig botConfig,
                         UserRepository userRepository) {
        this.alerts = alerts;
        this.connector = connector;
        this.restTemplate = restTemplate;
        this.botConfig = botConfig;
        this.userRepository = userRepository;
    }

    @PostConstruct
    void start() {
        if (!enabled) {
            log.info("health monitor disabled (alert.monitor.enabled=false)");
            return;
        }
        scheduler = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "health-monitor");
            t.setDaemon(true);
            return t;
        });
        // The first pass waits a full interval: at startup node-bot has not
        // connected yet and Mongo may still be warming, and alerting about the
        // boot sequence is how a monitor teaches people to ignore it.
        scheduler.scheduleWithFixedDelay(this::runSafely,
                INTERVAL.toSeconds(), INTERVAL.toSeconds(), TimeUnit.SECONDS);
        log.info("health monitor started, checking every {}s", INTERVAL.toSeconds());
    }

    private void runSafely() {
        try {
            check();
        } catch (Throwable t) {
            // A monitor that dies on an unexpected null is worse than no monitor,
            // because the absence of alerts reads as health.
            log.error("health check pass failed: {}", t.toString());
        }
    }

    /** One evaluation pass. Package-private so a test can drive it directly. */
    void check() {
        checkMongo();
        JsonNode stats = checkNodeBot();
        if (stats != null) {
            checkBots(stats);
            checkFcm(stats);
            checkDiscord(stats);
        }
        checkGateway();
    }

    // ---- individual conditions --------------------------------------------

    private void checkMongo() {
        try {
            userRepository.count();
            resolve("mongo.unreachable");
        } catch (Exception e) {
            degraded("mongo.unreachable", GRACE_MONGO, Alert.Severity.CRITICAL,
                    "MongoDB is unreachable",
                    "every read and write is failing: " + e.getClass().getSimpleName());
        }
    }

    /** @return node-bot's /stats, or null when it could not be read. */
    private JsonNode checkNodeBot() {
        if (!connector.isConnected()) {
            degraded("node-bot.disconnected", GRACE_NODE, Alert.Severity.CRITICAL,
                    "backend is not connected to the bot runtime",
                    "no bot can be started or stopped while this holds");
        } else {
            resolve("node-bot.disconnected");
        }

        try {
            String body = restTemplate.getForObject(botConfig.REST_URL() + "/stats", String.class);
            JsonNode stats = mapper.readTree(body == null ? "{}" : body);
            resolve("node-bot.unreachable");
            return stats;
        } catch (Exception e) {
            degraded("node-bot.unreachable", GRACE_NODE, Alert.Severity.CRITICAL,
                    "node-bot control surface is not answering",
                    "GET /stats failed: " + e.getClass().getSimpleName());
            return null;
        }
    }

    private void checkBots(JsonNode stats) {
        JsonNode bots = stats.path("bots");
        int total = bots.size();
        if (total == 0) {
            // Nothing running is a legitimate state (everyone stopped their bots).
            resolve("bots.down");
            resolve("bots.chat-muted");
            return;
        }

        List<String> down = new ArrayList<>();
        List<String> muted = new ArrayList<>();
        for (JsonNode bot : bots) {
            if (!bot.path("wsConnected").asBoolean(false)) {
                down.add(bot.path("serverName").asText(bot.path("botId").asText("?")));
            }
            if (bot.path("chatMuted").asBoolean(false)) {
                muted.add(bot.path("serverName").asText(bot.path("botId").asText("?")));
            }
        }

        if (down.isEmpty()) {
            resolve("bots.down");
        } else {
            // All of them at once is a different fault from one of them: one bot
            // is that game server having a bad day, all bots is us.
            boolean all = down.size() == total;
            degraded("bots.down", GRACE_BOTS,
                    all ? Alert.Severity.CRITICAL : Alert.Severity.WARNING,
                    all ? "every running bot is disconnected"
                            : down.size() + " of " + total + " bots are disconnected",
                    "servers: " + shortList(down));
        }

        if (muted.isEmpty()) {
            resolve("bots.chat-muted");
        } else {
            degraded("bots.chat-muted", GRACE_CHAT_MUTE, Alert.Severity.WARNING,
                    muted.size() + " bot(s) cannot post to team chat",
                    "the game server is refusing sends (usually: paired account offline) - "
                            + shortList(muted));
        }
    }

    /**
     * The two-day outage check. A push listener that is not running produces no
     * error anywhere — pairings and raid alarms simply never arrive, and every
     * other indicator stays green.
     */
    private void checkFcm(JsonNode stats) {
        int live = stats.path("fcmConnections").asInt(0);
        long expected;
        try {
            // On a stack where unset means OFF, only an explicit opt-in counts —
            // otherwise every linked user looks like a missing listener and this
            // alerts forever on a stack that is off by design.
            expected = fcmListenByDefault
                    ? userRepository.countExpectedFcmListeners()
                    : userRepository.countOptedInFcmListeners();
        } catch (Exception e) {
            return;                    // mongo already alerted; don't double-report
        }

        if (expected == 0 || live >= expected) {
            resolve("fcm.listeners.down");
            resolve("fcm.listeners.partial");
            return;
        }

        if (live == 0) {
            resolve("fcm.listeners.partial");
            degraded("fcm.listeners.down", GRACE_FCM, Alert.Severity.CRITICAL,
                    "no Rust+ push listeners are running",
                    "expected " + expected + ", live 0 - device pairings and raid alarms "
                            + "are silently not arriving for anyone");
        } else {
            resolve("fcm.listeners.down");
            degraded("fcm.listeners.partial", GRACE_FCM, Alert.Severity.WARNING,
                    live + " of " + expected + " push listeners are running",
                    "the users without one get no pairings and no raid alarms");
        }
    }

    private void checkDiscord(JsonNode stats) {
        JsonNode discord = stats.path("discord");
        if (!discord.path("enabled").asBoolean(false)) {
            resolve("discord.down");         // not configured is not broken
            return;
        }
        if (discord.path("ready").asBoolean(false)) {
            resolve("discord.down");
        } else {
            degraded("discord.down", GRACE_DISCORD, Alert.Severity.WARNING,
                    "the Discord bot is not connected",
                    "chat mirroring, !commands and alarm fallbacks are all off");
        }
    }

    private void checkGateway() {
        if (bmGatewayUrl == null || bmGatewayUrl.isBlank()) return;
        try {
            String body = restTemplate.getForObject(bmGatewayUrl + "/stats", String.class);
            JsonNode stats = mapper.readTree(body == null ? "{}" : body);
            resolve("bm-gateway.unreachable");

            // BM_DISABLED / no-token also reports blocked=true. That is a
            // configuration choice (the test stack runs that way permanently),
            // not a fault, and alerting on it would cry wolf forever.
            if (stats.path("config").path("disabled").asBoolean(false)) {
                resolve("bm-gateway.breaker-open");
                return;
            }
            if (stats.path("breaker").path("blocked").asBoolean(false)) {
                String kind = stats.path("breaker").path("kind").asText("unknown");
                degraded("bm-gateway.breaker-open", GRACE_GATEWAY,
                        // An IP or auth block is the 2026-06 incident repeating;
                        // a rate/network trip is self-healing and merely noisy.
                        ("ip-ban".equals(kind) || "auth".equals(kind))
                                ? Alert.Severity.CRITICAL : Alert.Severity.WARNING,
                        "BattleMetrics egress is blocked (" + kind + ")",
                        "player tracking and !online are answering from stale data");
            } else {
                resolve("bm-gateway.breaker-open");
            }
        } catch (Exception e) {
            degraded("bm-gateway.unreachable", GRACE_GATEWAY, Alert.Severity.WARNING,
                    "bm-gateway is not answering",
                    "player tracking is down: " + e.getClass().getSimpleName());
        }
    }

    // ---- grace-period bookkeeping -----------------------------------------

    /**
     * Report a condition as bad. It only becomes an alert once it has been bad
     * continuously for {@code grace} — a flap that clears in between resets the
     * clock, which is the entire point.
     */
    private void degraded(String key, Duration grace, Alert.Severity severity,
                          String title, String detail) {
        Instant since = pending.putIfAbsent(key, now());
        if (since == null) {
            log.debug("condition '{}' now failing, alerting in {}", key, grace);
            return;
        }
        if (now().isAfter(since.plus(grace))) {
            alerts.raise(key, severity, title,
                    detail + " (continuous for " + humanSince(since) + ")");
        }
    }

    /**
     * The clock, as one overridable method. Grace periods are the interesting
     * behaviour in this class and they are all measured in minutes, so a test
     * that could only verify them by sleeping would verify nothing.
     */
    Instant now() {
        return Instant.now();
    }

    private void resolve(String key) {
        pending.remove(key);
        alerts.clear(key);
    }

    private String humanSince(Instant since) {
        long minutes = Duration.between(since, now()).toMinutes();
        if (minutes < 60) return minutes + "m";
        return (minutes / 60) + "h" + (minutes % 60) + "m";
    }

    /** Keep an alert readable when 40 bots are down: name a few, count the rest. */
    private static String shortList(List<String> names) {
        if (names.size() <= 5) return String.join(", ", names);
        return String.join(", ", names.subList(0, 5)) + " and " + (names.size() - 5) + " more";
    }

    @PreDestroy
    void stop() {
        if (scheduler != null) scheduler.shutdownNow();
    }
}
