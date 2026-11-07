package nrck.rustplusBackend.alert;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.RustPlusAppWebsocketConnector;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.UserRepository;
import nrck.rustplusBackend.service.RelayGateService;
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
    /**
     * node-bot boots with its relay gate CLOSED until it has read the stored state
     * from this backend, retrying every 30s; five minutes of that is no longer a
     * boot sequence.
     */
    static final Duration GRACE_GATE_UNREAD = Duration.ofMinutes(5);

    static final String GATE_UNREAD_KEY = "relay.gate-unread";

    /** Connect timeout for the offline-game-server probe; only down bots are probed. */
    static final int PROBE_TIMEOUT_MS = 3000;

    private final AlertRouter alerts;
    private final RustPlusAppWebsocketConnector connector;
    private final RestTemplate restTemplate;
    private final BackendConfig.BotConfig botConfig;
    private final UserRepository userRepository;
    private final BotRepository botRepository;
    private final RelayGateService relayGate;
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
                         UserRepository userRepository, BotRepository botRepository,
                         RelayGateService relayGate) {
        this.relayGate = relayGate;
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
        checkRelayGate(stats);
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

    /**
     * What one running bot in /stats amounts to, for the alert math.
     *
     * <p>node-bot since the relay reports a per-bot {@code conn} object
     * ({@code {state, route, since, detail, serverStatus}}, docs/rustplus-relay.md
     * section 5) and has already done the judging, including asking BattleMetrics
     * whether the game server is online. When it is there, {@code conn.state}
     * decides. Older payloads without it keep the original reading of
     * {@code wsConnected} and {@code pairingRejected}.
     */
    enum BotHealth {
        /** socket up, getInfo answering */
        CONNECTED,
        /** not connected and not explained: the only bucket that can page */
        DOWN,
        /** not connected, direct route: the Rust+ port gets a TCP probe to tell DOWN from OFFLINE */
        PROBE,
        /** the game server itself is offline (BattleMetrics, or a refused TCP probe) */
        OFFLINE,
        /** the game server refuses the pairing; only the owner can fix it */
        PAIRING_REJECTED,
        /** the account token is missing, expired or refused: the owner must link Rust+ again */
        RELINK_NEEDED,
        /** no relay id (legacy bot on an updated server): the server must be paired again */
        REPAIR_NEEDED,
        /** the relay gate is tripped; relay.gate-tripped covers it */
        RELAY_PAUSED,
        /** the Steam account already has its relay sockets in use */
        ACCOUNT_BUSY
    }

    /** Pure, so the classification is testable on a JSON fixture alone. */
    static BotHealth classify(JsonNode bot) {
        JsonNode conn = bot.path("conn");
        String state = conn.isObject() ? conn.path("state").asText("") : "";
        if (!state.isEmpty()) {
            switch (state) {
                case "connected":
                    return BotHealth.CONNECTED;
                case "server_offline":
                    return BotHealth.OFFLINE;
                case "relink_needed":
                    return BotHealth.RELINK_NEEDED;
                case "repair_needed":
                    return BotHealth.REPAIR_NEEDED;
                case "pairing_rejected":
                    return BotHealth.PAIRING_REJECTED;
                case "relay_paused":
                    return BotHealth.RELAY_PAUSED;
                case "account_busy":
                    return BotHealth.ACCOUNT_BUSY;
                default:
                    // "down", "connecting", and anything a newer node-bot adds:
                    // unexplained, so it stays able to page.
                    return isRelay(bot) ? BotHealth.DOWN : BotHealth.PROBE;
            }
        }
        if (bot.path("pairingRejected").asBoolean(false)) return BotHealth.PAIRING_REJECTED;
        if (bot.path("wsConnected").asBoolean(false)) return BotHealth.CONNECTED;
        return isRelay(bot) ? BotHealth.DOWN : BotHealth.PROBE;
    }

    /**
     * A relay bot has no Rust+ port of its own to probe: its {@code server} field
     * is {@code relay:<serverId>}, and the socket goes to Facepunch. node-bot asks
     * BattleMetrics for those instead and reports {@code server_offline} itself.
     */
    static boolean isRelay(JsonNode bot) {
        return "relay".equals(bot.path("conn").path("route").asText(""))
                || "relay".equals(bot.path("route").asText(""))
                || bot.path("server").asText("").startsWith("relay:");
    }

    private BotCounts checkBots(JsonNode stats) {
        JsonNode bots = stats.path("bots");
        int total = bots.size();
        if (total == 0) {
            // Nothing running is a legitimate state (everyone stopped their bots).
            resolve("bots.down");
            resolve("bots.chat-muted");
            resolve("bots.pairing-rejected");
            resolve("bots.server-offline");
            resolve("bots.relink-needed");
            resolve("bots.repair-needed");
            resolve("bots.account-busy");
            return BotCounts.NONE;
        }

        List<BotRef> down = new ArrayList<>();
        List<BotRef> offline = new ArrayList<>();
        List<BotRef> muted = new ArrayList<>();
        List<BotRef> rejected = new ArrayList<>();
        List<BotRef> relink = new ArrayList<>();
        List<BotRef> repair = new ArrayList<>();
        List<BotRef> busy = new ArrayList<>();
        int paused = 0;
        // One probe per game server per pass, however many of its bots are down.
        Map<String, Boolean> reachable = new HashMap<>();
        int connected = 0;
        for (JsonNode bot : bots) {
            BotRef ref = new BotRef(bot.path("botId").asText("?"),
                    bot.path("serverName").asText("?"));
            BotHealth health = classify(bot);
            if (health == BotHealth.PROBE) {
                // A game server that is shut down, mid-wipe or gone for good drops
                // its bots too, and that was most of the bots.down WARNINGs on prod
                // (54 in the 30 days to 2026-10-19, one dead server re-notifying
                // every 6h). If its Rust+ port refuses a plain TCP connect, the
                // server is offline and there is nothing for us to fix: log only.
                // Only a server that answers while our bot still cannot connect
                // is our fault. Direct-route bots only; see isRelay.
                String server = bot.path("server").asText("");
                health = !server.isEmpty() && !reachable.computeIfAbsent(server, this::gameServerReachable)
                        ? BotHealth.OFFLINE : BotHealth.DOWN;
            }
            switch (health) {
                case CONNECTED -> connected++;
                case DOWN -> down.add(ref);
                case OFFLINE -> offline.add(ref);
                // The game server refuses this bot's PAIRING; the latch keeps it
                // deliberately offline and reprobes on its own 30-min clock. To
                // this check that read as an ordinary disconnected bot, and the
                // reprobe socket (up for about one monitor pass every half hour)
                // kept resolving and re-arming bots.down — a WARNING/RESOLVED
                // pair every 30 minutes, all night, measured 2026-08-15 on prod.
                // It is not an ops fault: only the owner can fix it (re-pair),
                // and the dashboard banner + admin runtime column already say so.
                case PAIRING_REJECTED -> rejected.add(ref);
                case RELINK_NEEDED -> relink.add(ref);
                case REPAIR_NEEDED -> repair.add(ref);
                case ACCOUNT_BUSY -> busy.add(ref);
                // The gate's own CRITICAL already says this, once, for all of them.
                case RELAY_PAUSED -> paused++;
                default -> down.add(ref);
            }
            if (bot.path("chatMuted").asBoolean(false)) {
                muted.add(ref);
            }
        }

        // Every bot that is down for a reason we cannot fix (or one with its own
        // alert) is out of the down math entirely, including the denominator, so
        // "every running bot is disconnected" still means US when the only
        // survivors are bots that are down for reasons we cannot fix.
        int considered = total - rejected.size() - offline.size() - relink.size()
                - repair.size() - busy.size() - paused;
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

        // The rest are INFO: in the log and /admin/alerts, never in Discord (the
        // webhook floor is WARNING). Each is a state only the bot's owner can
        // change, or nobody can, and the dashboard tells the owner directly.
        // server-offline: owner's call 2026-10-19.
        infoCondition("bots.server-offline", offline,
                offline.size() + " bot(s) waiting on an offline game server",
                "the game server is offline (BattleMetrics, or its Rust+ port refuses connections), "
                        + "nothing to fix on our side - ");
        // The latch flag holds steady through its own reprobes, so unlike
        // wsConnected this raises once and stays until recovery.
        infoCondition("bots.pairing-rejected", rejected,
                rejected.size() + " bot(s) refused by their game server (re-pair needed)", "");
        infoCondition("bots.relink-needed", relink,
                relink.size() + " bot(s) need their owner to link Rust+ again",
                "the account token is missing, expired or refused by the relay - ");
        infoCondition("bots.repair-needed", repair,
                repair.size() + " bot(s) need their server paired again in game",
                "no relay id: a legacy bot on a server that no longer accepts direct connections - ");
        infoCondition("bots.account-busy", busy,
                busy.size() + " bot(s) not dialing: their Steam account's relay sockets are in use",
                "RELAY_MAX_SOCKETS_PER_ACCOUNT reached for the account - ");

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
        return new BotCounts(total, connected);
    }

    /** An INFO bot condition with the standard bot grace: raise while non-empty, resolve when empty. */
    private void infoCondition(String key, List<BotRef> refs, String title, String detailPrefix) {
        if (refs.isEmpty()) {
            resolve(key);
            return;
        }
        degraded(key, GRACE_BOTS, Alert.Severity.INFO, title, detailPrefix + shortList(describe(refs)));
    }

    /**
     * The relay dead switch. Event-driven at the source (node-bot's trip report
     * raises it at once, see RelayGateService); this pass is the belt to that
     * braces: it re-raises (idempotently) for as long as either node-bot's live
     * gate or the stored record says tripped, and resolves only once both say
     * open, i.e. after a re-arm. No grace: a tripped gate is never a blip.
     *
     * <p>A trip node-bot holds but the record lacks (its report never arrived) is
     * WRITTEN here, so a node-bot restart, which reads the record on boot, cannot
     * quietly reopen the gate. Only after RelayGateService re-reads node's gate:
     * a /stats snapshot from just before a re-arm must not write the old trip back.
     */
    private void checkRelayGate(JsonNode stats) {
        JsonNode live = stats == null ? null : stats.path("relayGate");
        checkGateLoaded(live);
        boolean liveTripped = live != null && live.path("tripped").asBoolean(false);
        Map<String, Object> stored;
        try {
            stored = relayGate.state();
        } catch (Exception e) {
            stored = null;      // mongo.unreachable says so; never resolve on a failed read
        }
        boolean storedTripped = stored != null && Boolean.TRUE.equals(stored.get("tripped"));
        if (liveTripped && stored != null && !storedTripped) {
            String nodeReason = live.hasNonNull("reason") ? live.path("reason").asText() : null;
            Object events = live.hasNonNull("events") ? mapper.convertValue(live.get("events"), Object.class) : null;
            RelayGateService.Recovery recovery;
            try {
                recovery = relayGate.recoverTrip(nodeReason, events);
            } catch (Exception e) {
                log.warn("relay gate: could not record node-bot's trip: {}", e.toString());
                recovery = RelayGateService.Recovery.UNKNOWN;
            }
            if (recovery == null) recovery = RelayGateService.Recovery.UNKNOWN;
            switch (recovery) {
                case RECORDED -> {
                    // recordTrip persisted it and raised the CRITICAL
                    log.warn("relay gate: node-bot is tripped but the record was not; recorded it ({})", nodeReason);
                    return;
                }
                // node-bot says open after all: the snapshot predates a re-arm.
                case OPEN -> liveTripped = false;
                // STILL_TRIPPED / UNKNOWN: nothing written, but the alert goes up.
                default -> { }
            }
        }
        if (liveTripped || storedTripped) {
            String reason = liveTripped && live.hasNonNull("reason") ? live.path("reason").asText()
                    : stored == null || stored.get("reason") == null ? null : String.valueOf(stored.get("reason"));
            Object since = stored == null ? null : stored.get("since");
            relayGate.raiseAlert(reason, since instanceof Number n ? n.longValue() : null);
            return;
        }
        if (stored == null || stats == null) return;    // cannot see both sides: leave it as it is
        pending.remove(RelayGateService.ALERT_KEY);
        relayGate.resolveAlert();
    }

    /**
     * node-bot reports {@code relayGate.loaded: false} while it has not been able
     * to read the stored gate state. It keeps the gate closed meanwhile, which is
     * the safe failure, but every relay bot is paused for as long as it lasts and
     * nothing else would say so. A payload without {@code loaded} (older node-bot)
     * is not a fault; no payload at all tells nothing, so it changes nothing.
     */
    private void checkGateLoaded(JsonNode live) {
        if (live == null) return;
        JsonNode loaded = live.get("loaded");
        if (loaded != null && loaded.isBoolean() && !loaded.asBoolean()) {
            degraded(GATE_UNREAD_KEY, GRACE_GATE_UNREAD, Alert.Severity.WARNING,
                    "node-bot cannot read the relay gate state; relay bots are paused",
                    "GET /system/relayGate keeps failing from node-bot, which holds the gate closed "
                            + "until it can read it");
        } else {
            resolve(GATE_UNREAD_KEY);
        }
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
            // configuration choice (a stack without a BM token runs that way),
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
