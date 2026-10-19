package nrck.rustplusBackend.alert;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.RustPlusAppWebsocketConnector;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestTemplate;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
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

    /** Connect timeout for the offline-game-server probe; only down bots are probed. */
    static final int PROBE_TIMEOUT_MS = 3000;

    private final AlertRouter alerts;
    private final RustPlusAppWebsocketConnector connector;
    private final RestTemplate restTemplate;
    private final BackendConfig.BotConfig botConfig;
    private final UserRepository userRepository;
    private final BotRepository botRepository;
    private final ObjectMapper mapper = new ObjectMapper();

    @Value("${bm-gateway.url:}")
    private String bmGatewayUrl;

    // The gateway refuses every route but /health without this. Missing it here
    // did not fail loudly: the sweep caught the 401, raised
    // bm-gateway.unreachable forever, and — much worse — never reached the parse
    // below, so bm-gateway.breaker-open could never fire again. That is the
    // CRITICAL alert built to catch the 2026-06 BattleMetrics block repeating.
    @Value("${bm-gateway.key:}")
    private String bmGatewayKey;

    @Value("${alert.monitor.enabled:true}")
    private boolean enabled = true;

    /** Must match UserService: it decides which "expected listeners" count is right. */
    @Value("${app.fcm-listen-by-default:true}")
    private boolean fcmListenByDefault = true;

    /** condition key -> when it was first seen bad (cleared when it goes good). */
    private final Map<String, Instant> pending = new ConcurrentHashMap<>();

    private ScheduledExecutorService scheduler;

    /**
     * What the last pass actually saw, kept so something else can ask "how are we
     * doing" without repeating the work or reinterpreting the raw stats. The
     * community Discord bot's status presence reads this once a minute.
     *
     * <p>Deliberately separate from the alert table. An alert has already survived
     * its grace period, which is the whole reason it is worth telling a human
     * about; these are the plain numbers underneath, and they move every pass. A
     * status light driven by the numbers instead of the alerts would go red every
     * day at the game server restart, which is exactly what the grace periods
     * exist to prevent.
     *
     * @param fcmExpected -1 when Mongo could not be counted, which means the whole
     *                    snapshot is suspect and mongo.unreachable is already raised
     */
    public record Snapshot(Instant at, boolean nodeBotReachable, int botsTotal, int botsConnected,
                           int fcmLive, long fcmExpected, boolean gatewayOk) {
    }

    /** Null until the first pass completes, a full INTERVAL after boot. */
    private volatile Snapshot snapshot;

    private record BotCounts(int total, int connected) {
        static final BotCounts NONE = new BotCounts(0, 0);
    }

    /** One affected bot as /stats names it; the owner is resolved in {@link #describe}. */
    private record BotRef(String botId, String serverName) {
    }

    private record FcmCounts(int live, long expected) {
        static final FcmCounts NONE = new FcmCounts(0, 0);
    }

    /** @return the last completed pass, or null when none has run yet. */
    public Snapshot snapshot() {
        return snapshot;
    }

    public HealthMonitor(AlertRouter alerts, RustPlusAppWebsocketConnector connector,
                         RestTemplate restTemplate, BackendConfig.BotConfig botConfig,
                         UserRepository userRepository, BotRepository botRepository) {
        this.alerts = alerts;
        this.connector = connector;
        this.restTemplate = restTemplate;
        this.botConfig = botConfig;
        this.userRepository = userRepository;
        this.botRepository = botRepository;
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
        BotCounts bots = BotCounts.NONE;
        FcmCounts fcm = FcmCounts.NONE;
        if (stats != null) {
            bots = checkBots(stats);
            fcm = checkFcm(stats);
            checkDiscord(stats);
        }
        boolean gatewayOk = checkGateway();
        snapshot = new Snapshot(now(), stats != null, bots.total(), bots.connected(),
                fcm.live(), fcm.expected(), gatewayOk);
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

    private BotCounts checkBots(JsonNode stats) {
        JsonNode bots = stats.path("bots");
        int total = bots.size();
        if (total == 0) {
            // Nothing running is a legitimate state (everyone stopped their bots).
            resolve("bots.down");
            resolve("bots.chat-muted");
            resolve("bots.pairing-rejected");
            return BotCounts.NONE;
        }

        List<BotRef> down = new ArrayList<>();
        List<BotRef> offline = new ArrayList<>();
        List<BotRef> muted = new ArrayList<>();
        List<BotRef> rejected = new ArrayList<>();
        // One probe per game server per pass, however many of its bots are down.
        Map<String, Boolean> reachable = new HashMap<>();
        int disconnected = 0;
        for (JsonNode bot : bots) {
            BotRef ref = new BotRef(bot.path("botId").asText("?"),
                    bot.path("serverName").asText("?"));
            boolean up = bot.path("wsConnected").asBoolean(false);
            if (!up) {
                disconnected++;
            }
            if (bot.path("pairingRejected").asBoolean(false)) {
                // The game server refuses this bot's PAIRING; the latch keeps it
                // deliberately offline and reprobes on its own 30-min clock. To
                // this check that read as an ordinary disconnected bot, and the
                // reprobe socket (up for about one monitor pass every half hour)
                // kept resolving and re-arming bots.down — a WARNING/RESOLVED
                // pair every 30 minutes, all night, measured 2026-08-15 on prod.
                // It is not an ops fault: only the owner can fix it (re-pair),
                // and the dashboard banner + admin runtime column already say so.
                rejected.add(ref);
            } else if (!up) {
                // A game server that is shut down, mid-wipe or gone for good drops
                // its bots too, and that was most of the bots.down WARNINGs on prod
                // (54 in the 30 days to 2026-10-19, one dead server re-notifying
                // every 6h). If its Rust+ port refuses a plain TCP connect, the
                // server is offline and there is nothing for us to fix: log only.
                // Only a server that answers while our bot still cannot connect
                // is our fault.
                String server = bot.path("server").asText("");
                if (!server.isEmpty() && !reachable.computeIfAbsent(server, this::gameServerReachable)) {
                    offline.add(ref);
                } else {
                    down.add(ref);
                }
            }
            if (bot.path("chatMuted").asBoolean(false)) {
                muted.add(ref);
            }
        }

        // Latched bots and bots on an offline server are out of the down math
        // entirely — including the denominator, so "every running bot is
        // disconnected" still means US when the only survivors are bots that
        // are down for reasons we cannot fix.
        int considered = total - rejected.size() - offline.size();
        if (down.isEmpty()) {
            resolve("bots.down");
        } else {
            // All of them at once is a different fault from one of them: one bot
            // is that game server having a bad day, all bots is us.
            boolean all = down.size() == considered;
            degraded("bots.down", GRACE_BOTS,
                    all ? Alert.Severity.CRITICAL : Alert.Severity.WARNING,
                    all ? "every running bot is disconnected"
                            : down.size() + " of " + considered + " bots are disconnected",
                    shortList(describe(down)));
        }

        if (offline.isEmpty()) {
            resolve("bots.server-offline");
        } else {
            // INFO: in the log and /admin/alerts, never in Discord (the webhook
            // floor is WARNING). Owner's call 2026-10-19.
            degraded("bots.server-offline", GRACE_BOTS, Alert.Severity.INFO,
                    offline.size() + " bot(s) waiting on an offline game server",
                    "the Rust+ port refuses connections, nothing to fix on our side - "
                            + shortList(describe(offline)));
        }

        if (rejected.isEmpty()) {
            resolve("bots.pairing-rejected");
        } else {
            // INFO like bots.chat-muted, for the same reason: visible in the log
            // and /admin/alerts, never delivered to Discord (the webhook floor is
            // WARNING). The latch flag holds steady through its own reprobes, so
            // unlike wsConnected this raises once and stays until recovery.
            degraded("bots.pairing-rejected", GRACE_BOTS, Alert.Severity.INFO,
                    rejected.size() + " bot(s) refused by their game server (re-pair needed)",
                    shortList(describe(rejected)));
        }

        if (muted.isEmpty()) {
            resolve("bots.chat-muted");
        } else {
            // INFO, not WARNING, and deliberately: "worth knowing, not worth
            // waking up for". Nils' call 2026-07-30 after this ran 12h30m on one
            // server. It is not our fault and there is nothing to do about it —
            // Rustafied refuses every send while the paired account is offline,
            // which is server-side behaviour, and node-bot already tells the
            // affected user directly (rustplus/chatMute.js posts a notice into
            // their own Discord channel). An ops alert on top of that is a page
            // for somebody else's design decision.
            //
            // INFO keeps it fully visible without paging: LogAlertSink still
            // writes it to rustbot.alerts (so it is in the console viewer and
            // greppable), it still appears in /system/health's alert list, but
            // WebhookAlertSink's floor is WARNING so it never reaches Discord,
            // and the status light ignores INFO by design.
            degraded("bots.chat-muted", GRACE_CHAT_MUTE, Alert.Severity.INFO,
                    muted.size() + " bot(s) cannot post to team chat",
                    "the game server is refusing sends (usually: paired account offline) - "
                            + shortList(describe(muted)));
        }

        // The snapshot counts sockets, not judgements: a latched bot is excluded
        // from the ALERT above but is still not serving anyone, so the status
        // presence must not count it as connected.
        return new BotCounts(total, total - disconnected);
    }

    /**
     * The two-day outage check. A push listener that is not running produces no
     * error anywhere — pairings and raid alarms simply never arrive, and every
     * other indicator stays green.
     */
    private FcmCounts checkFcm(JsonNode stats) {
        int live = stats.path("fcmConnections").asInt(0);
        long expected;
        try {
            // This check polices the ALWAYS-ON contract: a listener that should
            // have been restored and wasn't. A stack that may not auto-start has
            // no such contract, and a manual opt-in there is deliberately not
            // restored after a restart, so a persisted "on" with nothing live is
            // the expected resting state rather than a fault. Counting opted-in
            // users here would alert on exactly that. Zero short-circuits to
            // "resolved" below; `live` is still reported either way.
            expected = fcmListenByDefault ? userRepository.countExpectedFcmListeners() : 0;
        } catch (Exception e) {
            // mongo already alerted; don't double-report. -1 marks the count as
            // unknown rather than as zero, which would read as "nobody expects a
            // listener" and look healthy.
            return new FcmCounts(live, -1);
        }

        if (expected == 0 || live >= expected) {
            resolve("fcm.listeners.down");
            resolve("fcm.listeners.partial");
            return new FcmCounts(live, expected);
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

        return new FcmCounts(live, expected);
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

    /** GET /stats, carrying the gateway key when one is configured. */
    private String statsBody() {
        if (bmGatewayKey == null || bmGatewayKey.isBlank()) {
            return restTemplate.getForObject(bmGatewayUrl + "/stats", String.class);
        }
        org.springframework.http.HttpHeaders headers = new org.springframework.http.HttpHeaders();
        headers.set("x-gateway-key", bmGatewayKey);
        return restTemplate.exchange(bmGatewayUrl + "/stats", org.springframework.http.HttpMethod.GET,
                new org.springframework.http.HttpEntity<>(headers), String.class).getBody();
    }

    /** @return true when BM egress is usable, or not configured on this stack. */
    private boolean checkGateway() {
        if (bmGatewayUrl == null || bmGatewayUrl.isBlank()) return true;
        try {
            String body = statsBody();
            JsonNode stats = mapper.readTree(body == null ? "{}" : body);
            resolve("bm-gateway.unreachable");

            // BM_DISABLED / no-token also reports blocked=true. That is a
            // configuration choice (the test stack runs that way permanently),
            // not a fault, and alerting on it would cry wolf forever.
            if (stats.path("config").path("disabled").asBoolean(false)) {
                resolve("bm-gateway.breaker-open");
                return true;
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
                return false;
            }
            resolve("bm-gateway.breaker-open");
            return true;
        } catch (Exception e) {
            degraded("bm-gateway.unreachable", GRACE_GATEWAY, Alert.Severity.WARNING,
                    "bm-gateway is not answering",
                    "player tracking is down: " + e.getClass().getSimpleName());
            return false;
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

    /**
     * Whether the game server's Rust+ port accepts a TCP connection at all.
     * {@code hostPort} is node-bot's {@code server} field, "ip:appPort".
     * Overridable for the same reason as {@link #now()}: a test must not dial
     * the internet. Anything unparseable counts as reachable, so a malformed
     * field can never hide a real bots.down.
     */
    boolean gameServerReachable(String hostPort) {
        int colon = hostPort.lastIndexOf(':');
        if (colon <= 0) return true;
        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress(hostPort.substring(0, colon),
                    Integer.parseInt(hostPort.substring(colon + 1))), PROBE_TIMEOUT_MS);
            return true;
        } catch (IllegalArgumentException e) {
            // bad port number (NumberFormatException is one of these)
            return true;
        } catch (IOException e) {
            return false;
        }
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

    /**
     * "botId: ..., user: ..., server: ..." per affected bot. Everything else in
     * the pipeline identifies bots by id alone, and mapping an id to a human
     * means opening each bot in the admin panel — the alert should hand over
     * the mapping instead. Owner names come from Mongo in one findAllById; if
     * that read fails the entries fall back to "user: ?" (mongo.unreachable is
     * its own alert, and a degraded label must never cost this alert).
     */
    private List<String> describe(List<BotRef> refs) {
        Map<String, String> owners = new HashMap<>();
        try {
            botRepository.findAllById(refs.stream().map(BotRef::botId).toList())
                    .forEach(doc -> owners.put(doc.getId(), doc.getOwnerName()));
        } catch (Exception e) {
            log.debug("owner lookup for alert detail failed: {}", e.toString());
        }
        List<String> out = new ArrayList<>(refs.size());
        for (BotRef ref : refs) {
            String owner = owners.get(ref.botId());
            out.add("botId: " + ref.botId()
                    + ", user: " + (owner == null || owner.isBlank() ? "?" : owner)
                    + ", server: " + ref.serverName());
        }
        return out;
    }

    /** Keep an alert readable when 40 bots are down: name a few, count the rest.
     *  Joined with ";" because the entries themselves contain commas. */
    private static String shortList(List<String> names) {
        if (names.size() <= 5) return String.join("; ", names);
        return String.join("; ", names.subList(0, 5)) + " and " + (names.size() - 5) + " more";
    }

    @PreDestroy
    void stop() {
        if (scheduler != null) scheduler.shutdownNow();
    }
}
