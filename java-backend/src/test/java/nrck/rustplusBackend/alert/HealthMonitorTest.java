package nrck.rustplusBackend.alert;

import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.RustPlusAppWebsocketConnector;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.client.RestTemplate;

import java.time.Duration;
import java.time.Instant;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.contains;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.*;

/**
 * What is tested here is the judgement, not the plumbing: when the monitor stays
 * quiet. A monitor that fires on every transient blip trains its reader to
 * ignore it, at which point it is worse than nothing — it looks like coverage.
 */
class HealthMonitorTest {

    /** Short name for the gate service's recovery outcome. */
    private static final class RelayGateRecovery {
        static final nrck.rustplusBackend.service.RelayGateService.Recovery RECORDED =
                nrck.rustplusBackend.service.RelayGateService.Recovery.RECORDED;
        static final nrck.rustplusBackend.service.RelayGateService.Recovery OPEN =
                nrck.rustplusBackend.service.RelayGateService.Recovery.OPEN;
        static final nrck.rustplusBackend.service.RelayGateService.Recovery STILL_TRIPPED =
                nrck.rustplusBackend.service.RelayGateService.Recovery.STILL_TRIPPED;
    }

    private AlertRouter router;
    private RustPlusAppWebsocketConnector connector;
    private RestTemplate restTemplate;
    private UserRepository userRepository;
    private BotRepository botRepository;
    private nrck.rustplusBackend.service.RelayGateService relayGate;
    /** What the stored relay-gate record says; open unless a test trips it. */
    private java.util.Map<String, Object> storedGate = openGate();

    /** Lets a test move the clock past a grace period without sleeping for 20 minutes. */
    private Instant now = Instant.parse("2026-07-27T12:00:00Z");

    private HealthMonitor monitor;

    /** Game servers ("ip:port") whose Rust+ port refuses the probe; everything else answers. */
    private final java.util.Set<String> offlineServers = new java.util.HashSet<>();
    /** Every "ip:port" the monitor tried to TCP-probe. */
    private final java.util.List<String> probed = new java.util.ArrayList<>();

    private static final String HEALTHY_STATS = """
            {"bots":[{"botId":"a","serverName":"Rustafied","wsConnected":true,"chatMuted":false}],
             "fcmConnections":2,
             "discord":{"enabled":true,"ready":true}}
            """;

    @BeforeEach
    void setUp() {
        router = spy(new AlertRouter(java.util.List.of()));
        connector = mock(RustPlusAppWebsocketConnector.class);
        restTemplate = mock(RestTemplate.class);
        userRepository = mock(UserRepository.class);
        botRepository = mock(BotRepository.class);
        relayGate = mock(nrck.rustplusBackend.service.RelayGateService.class);
        when(relayGate.state()).thenAnswer(i -> storedGate);

        when(connector.isConnected()).thenReturn(true);
        when(userRepository.count()).thenReturn(8L);
        when(userRepository.countExpectedFcmListeners()).thenReturn(2L);
        when(botRepository.findAllById(any())).thenReturn(java.util.List.of());

        monitor = new HealthMonitor(router, connector, restTemplate,
                new BackendConfig.BotConfig("http://node:2266", "ws://node:7090/ws", "key"),
                userRepository, botRepository, relayGate) {
            @Override Instant now() { return now; }
            @Override boolean gameServerReachable(String hostPort) {
                probed.add(hostPort);
                return !offlineServers.contains(hostPort);
            }
        };
        // No gateway configured by default; the gateway tests set it.
        ReflectionTestUtils.setField(monitor, "bmGatewayUrl", "");
        when(restTemplate.getForObject(contains("/stats"), eq(String.class)))
                .thenReturn(HEALTHY_STATS);
    }

    private void advance(Duration by) {
        now = now.plus(by);
    }

    @Test
    void aHealthySystemRaisesNothing() {
        monitor.check();
        monitor.check();
        verify(router, never()).raise(anyString(), any(), anyString(), anyString());
    }

    /**
     * The daily game-server restart drops every bot at once, for minutes. Alerting
     * on the first observation would page once a day, forever, for normal
     * behaviour — which is precisely how a channel gets muted.
     */
    @Test
    void aFaultIsNotAlertedOnTheFirstPass() {
        when(connector.isConnected()).thenReturn(false);

        monitor.check();
        verify(router, never()).raise(eq("node-bot.disconnected"), any(), anyString(), anyString());

        advance(Duration.ofMinutes(1));
        monitor.check();
        verify(router, never()).raise(eq("node-bot.disconnected"), any(), anyString(), anyString());
    }

    @Test
    void aFaultThatPersistsPastItsGracePeriodIsAlerted() {
        when(connector.isConnected()).thenReturn(false);

        monitor.check();                                  // starts the clock
        advance(HealthMonitor.GRACE_NODE.plusMinutes(1));
        monitor.check();

        verify(router).raise(eq("node-bot.disconnected"), eq(Alert.Severity.CRITICAL),
                anyString(), contains("continuous for"));
    }

    /** A blip that clears must reset the clock, or two unrelated blips add up to an alert. */
    @Test
    void recoveryResetsTheGraceClock() {
        when(connector.isConnected()).thenReturn(false);
        monitor.check();

        advance(Duration.ofMinutes(2));
        when(connector.isConnected()).thenReturn(true);
        monitor.check();                                  // recovered before the grace elapsed

        advance(Duration.ofMinutes(2));
        when(connector.isConnected()).thenReturn(false);
        monitor.check();                                  // a NEW fault, clock starts again
        advance(Duration.ofMinutes(2));
        monitor.check();

        verify(router, never()).raise(eq("node-bot.disconnected"), any(), anyString(), anyString());
    }

    /**
     * The two-day outage, as a test. Everything else is green: the backend is up,
     * the bots are connected, the dashboard works. Only this number is wrong.
     */
    @Test
    void zeroPushListenersWhileSomeAreExpectedIsCritical() {
        when(restTemplate.getForObject(contains("/stats"), eq(String.class)))
                .thenReturn("""
                        {"bots":[],"fcmConnections":0,"discord":{"enabled":false}}
                        """);

        monitor.check();
        advance(HealthMonitor.GRACE_FCM.plusMinutes(1));
        monitor.check();

        verify(router).raise(eq("fcm.listeners.down"), eq(Alert.Severity.CRITICAL),
                anyString(), contains("expected 2"));
    }

    @Test
    void noListenersExpectedMeansNoAlert() {
        when(userRepository.countExpectedFcmListeners()).thenReturn(0L);
        when(restTemplate.getForObject(contains("/stats"), eq(String.class)))
                .thenReturn("""
                        {"bots":[],"fcmConnections":0,"discord":{"enabled":false}}
                        """);

        monitor.check();
        advance(Duration.ofHours(1));
        monitor.check();

        verify(router, never()).raise(startsWith("fcm."), any(), anyString(), anyString());
    }

    @Test
    void everyBotDisconnectedIsWorseThanSomeBotsDisconnected() {
        when(restTemplate.getForObject(contains("/stats"), eq(String.class)))
                .thenReturn("""
                        {"bots":[{"botId":"a","serverName":"one","wsConnected":false},
                                 {"botId":"b","serverName":"two","wsConnected":false}],
                         "fcmConnections":2,"discord":{"enabled":false}}
                        """);

        monitor.check();
        advance(HealthMonitor.GRACE_BOTS.plusMinutes(1));
        monitor.check();

        verify(router).raise(eq("bots.down"), eq(Alert.Severity.CRITICAL), anyString(), anyString());
    }

    /**
     * The alert must hand over the botId -> human mapping itself. Everything in
     * the pipeline names bots by id, and before this the only way to learn WHOSE
     * bot was down was opening each one in the admin panel.
     */
    @Test
    void aDownBotIsNamedWithIdOwnerAndServer() {
        when(restTemplate.getForObject(contains("/stats"), eq(String.class)))
                .thenReturn("""
                        {"bots":[{"botId":"b1","serverName":"Rustafied","wsConnected":false},
                                 {"botId":"b2","serverName":"Rustoria","wsConnected":true}],
                         "fcmConnections":2,"discord":{"enabled":false}}
                        """);
        var doc = new nrck.rustplusBackend.model.RustPlusBot();
        doc.setId("b1");
        doc.setOwnerName("nils");
        when(botRepository.findAllById(any())).thenReturn(java.util.List.of(doc));

        monitor.check();
        advance(HealthMonitor.GRACE_BOTS.plusMinutes(1));
        monitor.check();

        verify(router).raise(eq("bots.down"), eq(Alert.Severity.WARNING),
                anyString(), contains("botId: b1, user: nils, server: Rustafied"));
    }

    /**
     * The 2026-08-15 all-nighter: a pairing-latched bot is deliberately offline,
     * and its 30-min reprobe socket is up for about one monitor pass. Counted as
     * an ordinary disconnected bot, that produced a WARNING/RESOLVED pair every
     * half hour, forever. Latched bots belong to their own condition, at a
     * severity the webhook never delivers — only the owner can fix a dead
     * pairing, and the dashboard already tells them.
     */
    @Test
    void aPairingRejectedBotIsItsOwnInfoConditionNotADownBot() {
        when(restTemplate.getForObject(contains("/stats"), eq(String.class)))
                .thenReturn("""
                        {"bots":[{"botId":"b1","wsConnected":false,"pairingRejected":true}],
                         "fcmConnections":2,"discord":{"enabled":false}}
                        """);

        monitor.check();
        advance(HealthMonitor.GRACE_BOTS.plusMinutes(1));
        monitor.check();

        verify(router, never()).raise(eq("bots.down"), any(), anyString(), anyString());
        verify(router).raise(eq("bots.pairing-rejected"), eq(Alert.Severity.INFO),
                contains("re-pair"), contains("botId: b1"));
    }

    /**
     * The latched bot must also leave the down MATH: with it excluded from the
     * denominator, the one genuinely-down bot of the remaining two reads
     * "1 of 2", and every non-latched bot down still escalates to CRITICAL.
     */
    @Test
    void latchedBotsAreExcludedFromTheDownDenominator() {
        when(restTemplate.getForObject(contains("/stats"), eq(String.class)))
                .thenReturn("""
                        {"bots":[{"botId":"b1","wsConnected":false,"pairingRejected":true},
                                 {"botId":"b2","serverName":"one","wsConnected":false},
                                 {"botId":"b3","serverName":"two","wsConnected":true}],
                         "fcmConnections":2,"discord":{"enabled":false}}
                        """);

        monitor.check();
        advance(HealthMonitor.GRACE_BOTS.plusMinutes(1));
        monitor.check();

        verify(router).raise(eq("bots.down"), eq(Alert.Severity.WARNING),
                contains("1 of 2"), contains("botId: b2"));
    }

    /**
     * Most of prod's bots.down WARNINGs were a game server that was simply
     * offline: shut down, mid-wipe, or gone. Owner's call 2026-10-19: keep it in
     * the log, never in Discord. INFO is the severity that means exactly that.
     */
    @Test
    void aBotOnAnOfflineGameServerIsLoggedNotPaged() {
        offlineServers.add("1.2.3.4:28082");
        when(restTemplate.getForObject(contains("/stats"), eq(String.class)))
                .thenReturn("""
                        {"bots":[{"botId":"b1","server":"1.2.3.4:28082","serverName":"Gone",
                                  "wsConnected":false},
                                 {"botId":"b2","server":"5.6.7.8:28082","wsConnected":true}],
                         "fcmConnections":2,"discord":{"enabled":false}}
                        """);

        monitor.check();
        advance(HealthMonitor.GRACE_BOTS.plusMinutes(1));
        monitor.check();

        verify(router, never()).raise(eq("bots.down"), any(), anyString(), anyString());
        verify(router).raise(eq("bots.server-offline"), eq(Alert.Severity.INFO),
                anyString(), contains("botId: b1"));
    }

    /**
     * The probe only excuses a server that refuses us. One that answers while
     * our bot still cannot connect is our fault and pages as before, and the
     * offline bot leaves the denominator the way a latched one does.
     */
    @Test
    void aReachableServerWithADownBotIsStillOurFault() {
        offlineServers.add("1.2.3.4:28082");
        when(restTemplate.getForObject(contains("/stats"), eq(String.class)))
                .thenReturn("""
                        {"bots":[{"botId":"b1","server":"1.2.3.4:28082","wsConnected":false},
                                 {"botId":"b2","server":"5.6.7.8:28082","wsConnected":false},
                                 {"botId":"b3","server":"9.9.9.9:28082","wsConnected":true}],
                         "fcmConnections":2,"discord":{"enabled":false}}
                        """);

        monitor.check();
        advance(HealthMonitor.GRACE_BOTS.plusMinutes(1));
        monitor.check();

        verify(router).raise(eq("bots.down"), eq(Alert.Severity.WARNING),
                contains("1 of 2"), contains("botId: b2"));
    }

    /** The server coming back clears the condition rather than leaving it stuck. */
    @Test
    void anOfflineServerComingBackResolves() {
        offlineServers.add("1.2.3.4:28082");
        when(restTemplate.getForObject(contains("/stats"), eq(String.class)))
                .thenReturn("""
                        {"bots":[{"botId":"b1","server":"1.2.3.4:28082","wsConnected":false}],
                         "fcmConnections":2,"discord":{"enabled":false}}
                        """);
        monitor.check();
        advance(HealthMonitor.GRACE_BOTS.plusMinutes(1));
        monitor.check();

        when(restTemplate.getForObject(contains("/stats"), eq(String.class)))
                .thenReturn("""
                        {"bots":[{"botId":"b1","server":"1.2.3.4:28082","wsConnected":true}],
                         "fcmConnections":2,"discord":{"enabled":false}}
                        """);
        monitor.check();

        verify(router).clear("bots.server-offline");
    }

    /** Mongo being down already has its own alert; it must never cost this one. */
    @Test
    void anOwnerLookupFailureStillAlertsWithAFallbackLabel() {
        when(restTemplate.getForObject(contains("/stats"), eq(String.class)))
                .thenReturn("""
                        {"bots":[{"botId":"b1","serverName":"Rustafied","wsConnected":false}],
                         "fcmConnections":2,"discord":{"enabled":false}}
                        """);
        when(botRepository.findAllById(any())).thenThrow(new RuntimeException("mongo down"));

        monitor.check();
        advance(HealthMonitor.GRACE_BOTS.plusMinutes(1));
        monitor.check();

        verify(router).raise(eq("bots.down"), eq(Alert.Severity.CRITICAL),
                anyString(), contains("botId: b1, user: ?, server: Rustafied"));
    }

    /**
     * A stack without a BM token runs with BM_DISABLED permanently, and prod did for weeks
     * during the BattleMetrics block. The breaker reports blocked=true for that,
     * and alerting on a deliberate configuration would mean one permanent, false,
     * unfixable alert — the fastest way to teach someone the panel is wrong.
     */
    @Test
    void aDeliberatelyDisabledGatewayIsNotAFault() {
        ReflectionTestUtils.setField(monitor, "bmGatewayUrl", "http://gw:8090");
        when(restTemplate.getForObject(contains("gw"), eq(String.class)))
                .thenReturn("""
                        {"config":{"disabled":true},"breaker":{"blocked":true,"kind":"no-token"}}
                        """);

        monitor.check();
        advance(Duration.ofHours(2));
        monitor.check();

        verify(router, never()).raise(startsWith("bm-gateway."), any(), anyString(), anyString());
    }

    @Test
    void anIpBanOnTheGatewayIsCriticalRatherThanMerelyDegraded() {
        ReflectionTestUtils.setField(monitor, "bmGatewayUrl", "http://gw:8090");
        when(restTemplate.getForObject(contains("gw"), eq(String.class)))
                .thenReturn("""
                        {"config":{"disabled":false},"breaker":{"blocked":true,"kind":"ip-ban"}}
                        """);

        monitor.check();
        advance(HealthMonitor.GRACE_GATEWAY.plusMinutes(1));
        monitor.check();

        verify(router).raise(eq("bm-gateway.breaker-open"), eq(Alert.Severity.CRITICAL),
                anyString(), anyString());
    }

    /**
     * A muted chat is real, unactionable, and somebody else's design decision:
     * Rustafied refuses every send while the paired account is offline, and
     * node-bot already tells the affected user in their own Discord channel.
     * Nils' call after it ran 12h30m on one server was "log it, don't alert me".
     *
     * <p>INFO is how that is expressed, and it is load-bearing rather than
     * cosmetic — {@code WebhookAlertSink}'s floor is WARNING, so INFO is exactly
     * the severity that reaches the log and the admin panel but never Discord.
     * Pinned here because the next person to "tidy up" the severity would silently
     * start paging for it again.
     */
    @Test
    void aMutedChatIsLoggedButNeverPaged() {
        when(restTemplate.getForObject(contains("/stats"), eq(String.class)))
                .thenReturn("""
                        {"bots":[{"botId":"a","serverName":"Rustafied.com - EU Long",
                                  "wsConnected":true,"chatMuted":true}],
                         "fcmConnections":2,"discord":{"enabled":false}}
                        """);

        monitor.check();
        advance(HealthMonitor.GRACE_CHAT_MUTE.plusMinutes(1));
        monitor.check();

        // Raised, so it is greppable and visible in /system/health...
        verify(router).raise(eq("bots.chat-muted"), eq(Alert.Severity.INFO),
                anyString(), contains("Rustafied"));
        // ...but never at a severity the webhook would deliver.
        verify(router, never()).raise(eq("bots.chat-muted"), eq(Alert.Severity.WARNING),
                anyString(), anyString());
        verify(router, never()).raise(eq("bots.chat-muted"), eq(Alert.Severity.CRITICAL),
                anyString(), anyString());
    }

    /** A mute must not be confused with a disconnect: the bot is up and polling. */
    @Test
    void aMutedChatIsNotABotBeingDown() {
        when(restTemplate.getForObject(contains("/stats"), eq(String.class)))
                .thenReturn("""
                        {"bots":[{"botId":"a","serverName":"Rustafied.com - EU Long",
                                  "wsConnected":true,"chatMuted":true}],
                         "fcmConnections":2,"discord":{"enabled":false}}
                        """);

        monitor.check();
        advance(Duration.ofHours(13));
        monitor.check();

        verify(router, never()).raise(eq("bots.down"), any(), anyString(), anyString());
    }

    @Test
    void anUnreadableStatsResponseDoesNotKillTheMonitor() {
        when(restTemplate.getForObject(contains("/stats"), eq(String.class)))
                .thenThrow(new RuntimeException("connection refused"));

        assertDoesNotThrow(() -> monitor.check());
        assertDoesNotThrow(() -> monitor.check());
    }

    // ---- relay era: node-bot's per-bot conn.state ----------------------------

    private static java.util.Map<String, Object> openGate() {
        java.util.Map<String, Object> gate = new java.util.HashMap<>();
        gate.put("tripped", false);
        gate.put("reason", null);
        gate.put("since", null);
        gate.put("events", java.util.List.of());
        return gate;
    }

    private void stats(String json) {
        when(restTemplate.getForObject(contains("/stats"), eq(String.class))).thenReturn(json);
    }

    private void pastBotGrace() {
        monitor.check();
        advance(HealthMonitor.GRACE_BOTS.plusMinutes(1));
        monitor.check();
    }

    /** The table node-bot's connState.js and this monitor have to agree on. */
    @Test
    void connStateDecidesTheClassificationWhenPresent() throws Exception {
        com.fasterxml.jackson.databind.ObjectMapper m = new com.fasterxml.jackson.databind.ObjectMapper();
        java.util.Map<String, HealthMonitor.BotHealth> expected = java.util.Map.of(
                "connected", HealthMonitor.BotHealth.CONNECTED,
                "server_offline", HealthMonitor.BotHealth.OFFLINE,
                "relink_needed", HealthMonitor.BotHealth.RELINK_NEEDED,
                "repair_needed", HealthMonitor.BotHealth.REPAIR_NEEDED,
                "pairing_rejected", HealthMonitor.BotHealth.PAIRING_REJECTED,
                "relay_paused", HealthMonitor.BotHealth.RELAY_PAUSED,
                "account_busy", HealthMonitor.BotHealth.ACCOUNT_BUSY,
                "down", HealthMonitor.BotHealth.DOWN,
                "connecting", HealthMonitor.BotHealth.DOWN,
                "some_future_state", HealthMonitor.BotHealth.DOWN);
        for (var e : expected.entrySet()) {
            var bot = m.readTree("{\"botId\":\"b\",\"server\":\"relay:abc\",\"wsConnected\":false,"
                    + "\"conn\":{\"state\":\"" + e.getKey() + "\",\"route\":\"relay\"}}");
            assertEquals(e.getValue(), HealthMonitor.classify(bot), e.getKey());
        }
        // A DIRECT bot that is down still gets the TCP probe.
        assertEquals(HealthMonitor.BotHealth.PROBE, HealthMonitor.classify(m.readTree(
                "{\"server\":\"1.2.3.4:28082\",\"conn\":{\"state\":\"down\",\"route\":\"direct\"}}")));
        // conn wins over the legacy flags it replaces.
        assertEquals(HealthMonitor.BotHealth.CONNECTED, HealthMonitor.classify(m.readTree(
                "{\"wsConnected\":false,\"pairingRejected\":true,\"conn\":{\"state\":\"connected\"}}")));
    }

    /** An older node-bot sends no conn at all; the original reading must hold. */
    @Test
    void legacyPayloadsWithoutConnKeepTheOldReading() throws Exception {
        com.fasterxml.jackson.databind.ObjectMapper m = new com.fasterxml.jackson.databind.ObjectMapper();
        assertEquals(HealthMonitor.BotHealth.CONNECTED,
                HealthMonitor.classify(m.readTree("{\"wsConnected\":true}")));
        assertEquals(HealthMonitor.BotHealth.PAIRING_REJECTED,
                HealthMonitor.classify(m.readTree("{\"wsConnected\":false,\"pairingRejected\":true}")));
        assertEquals(HealthMonitor.BotHealth.PROBE,
                HealthMonitor.classify(m.readTree("{\"wsConnected\":false,\"server\":\"1.2.3.4:28082\"}")));
        // ...except that a relay server field is never probed, conn or not.
        assertEquals(HealthMonitor.BotHealth.DOWN,
                HealthMonitor.classify(m.readTree("{\"wsConnected\":false,\"server\":\"relay:abc\"}")));
    }

    /**
     * An expired or refused account token is the owner's to fix (link Rust+
     * again), and the dashboard tells them. It must not page as a down bot, and
     * it must leave the down denominator like a latched bot does.
     */
    @Test
    void aBotNeedingARelinkIsItsOwnInfoConditionNotADownBot() {
        stats("""
                {"bots":[{"botId":"b1","server":"relay:s1","wsConnected":false,
                          "conn":{"state":"relink_needed","route":"relay"}},
                         {"botId":"b2","server":"relay:s2","wsConnected":false,
                          "conn":{"state":"down","route":"relay"}},
                         {"botId":"b3","server":"relay:s3","wsConnected":true,
                          "conn":{"state":"connected","route":"relay"}}],
                 "fcmConnections":2,"discord":{"enabled":false}}
                """);

        pastBotGrace();

        verify(router).raise(eq("bots.relink-needed"), eq(Alert.Severity.INFO),
                contains("link Rust+ again"), contains("botId: b1"));
        verify(router).raise(eq("bots.down"), eq(Alert.Severity.WARNING),
                contains("1 of 2"), contains("botId: b2"));
    }

    @Test
    void aBotNeedingARepairIsInfo() {
        stats("""
                {"bots":[{"botId":"b1","server":"1.2.3.4:28082","wsConnected":false,
                          "conn":{"state":"repair_needed","route":"direct"}}],
                 "fcmConnections":2,"discord":{"enabled":false}}
                """);

        pastBotGrace();

        verify(router, never()).raise(eq("bots.down"), any(), anyString(), anyString());
        verify(router).raise(eq("bots.repair-needed"), eq(Alert.Severity.INFO),
                contains("paired again"), contains("botId: b1"));
        assertTrue(probed.isEmpty(), "repair_needed is already explained; no probe");
    }

    @Test
    void aBusyAccountIsInfo() {
        stats("""
                {"bots":[{"botId":"b1","server":"relay:s1","wsConnected":false,
                          "conn":{"state":"account_busy","route":"relay"}}],
                 "fcmConnections":2,"discord":{"enabled":false}}
                """);

        pastBotGrace();

        verify(router, never()).raise(eq("bots.down"), any(), anyString(), anyString());
        verify(router).raise(eq("bots.account-busy"), eq(Alert.Severity.INFO), anyString(), contains("botId: b1"));
    }

    /**
     * A tripped gate pauses every relay bot at once. The gate's own CRITICAL says
     * so; the same event must not ALSO page as "every running bot is
     * disconnected".
     */
    @Test
    void relayPausedBotsAreCoveredByTheGateNotByBotsDown() {
        stats("""
                {"bots":[{"botId":"b1","server":"relay:s1","wsConnected":false,
                          "conn":{"state":"relay_paused","route":"relay"}},
                         {"botId":"b2","server":"relay:s2","wsConnected":false,
                          "conn":{"state":"relay_paused","route":"relay"}}],
                 "fcmConnections":2,"discord":{"enabled":false}}
                """);

        pastBotGrace();

        verify(router, never()).raise(eq("bots.down"), any(), anyString(), anyString());
    }

    /** node-bot asked BattleMetrics already; the backend must not dial anything. */
    @Test
    void aServerOfflineFromNodeIsInfoWithoutAProbe() {
        stats("""
                {"bots":[{"botId":"b1","server":"relay:s1","serverName":"Gone","wsConnected":false,
                          "conn":{"state":"server_offline","route":"relay","serverStatus":"offline"}}],
                 "fcmConnections":2,"discord":{"enabled":false}}
                """);

        pastBotGrace();

        verify(router, never()).raise(eq("bots.down"), any(), anyString(), anyString());
        verify(router).raise(eq("bots.server-offline"), eq(Alert.Severity.INFO), anyString(), contains("botId: b1"));
        assertTrue(probed.isEmpty());
    }

    /**
     * "relay:&lt;serverId&gt;" is not a host:port. Probing it used to be harmless
     * only because it was unparseable; a relay bot that is down with BM saying
     * its server is online is OUR problem and pages.
     */
    @Test
    void aDownRelayBotIsNeverProbedAndStillPages() {
        stats("""
                {"bots":[{"botId":"b1","server":"relay:s1","wsConnected":false,
                          "conn":{"state":"down","route":"relay","serverStatus":"online"}}],
                 "fcmConnections":2,"discord":{"enabled":false}}
                """);

        pastBotGrace();

        verify(router).raise(eq("bots.down"), eq(Alert.Severity.CRITICAL), anyString(), contains("botId: b1"));
        assertTrue(probed.isEmpty());
    }

    /** A direct bot keeps the probe: its server refusing TCP is still "offline, not us". */
    @Test
    void aDownDirectBotIsStillProbed() {
        offlineServers.add("1.2.3.4:28082");
        stats("""
                {"bots":[{"botId":"b1","server":"1.2.3.4:28082","wsConnected":false,
                          "conn":{"state":"down","route":"direct","serverStatus":"unknown"}}],
                 "fcmConnections":2,"discord":{"enabled":false}}
                """);

        pastBotGrace();

        verify(router, never()).raise(eq("bots.down"), any(), anyString(), anyString());
        verify(router).raise(eq("bots.server-offline"), eq(Alert.Severity.INFO), anyString(), contains("botId: b1"));
        assertEquals("1.2.3.4:28082", probed.get(0));
    }

    // ---- relay gate --------------------------------------------------------

    private java.util.Map<String, Object> trippedGate(String reason) {
        java.util.Map<String, Object> gate = new java.util.HashMap<>(openGate());
        gate.put("tripped", true);
        gate.put("reason", reason);
        gate.put("since", 1_789_000_000_000L);
        return gate;
    }

    /** No grace: a tripped gate is never a blip, and it is on the first pass. */
    @Test
    void aTrippedGateOnNodeRaisesOnTheFirstPass() {
        storedGate = trippedGate("429 from 2 bots");
        stats("""
                {"bots":[],"fcmConnections":2,"discord":{"enabled":false},
                 "relayGate":{"tripped":true,"reason":"429 from 2 bots","loaded":true}}
                """);

        monitor.check();

        verify(relayGate).raiseAlert(eq("429 from 2 bots"), any());
        verify(relayGate, never()).recordTrip(any(), any());
        verify(relayGate, never()).resolveAlert();
    }

    private void nodeTrippedButRecordOpen() {
        stats("""
                {"bots":[],"fcmConnections":2,"discord":{"enabled":false},
                 "relayGate":{"tripped":true,"reason":"429 from 2 bots","loaded":true,
                              "events":[{"botId":"b1","status":429}]}}
                """);
    }

    /**
     * node-bot is tripped but the record is not (its trip report was lost). The
     * gate service re-reads node's own gate and writes the trip, so a node-bot
     * restart, which boots from the record, cannot reopen it.
     */
    @Test
    void aTripOnlyNodeKnowsAboutGoesToTheGateServiceToBeRecorded() {
        when(relayGate.recoverTrip(any(), any())).thenReturn(RelayGateRecovery.RECORDED);
        nodeTrippedButRecordOpen();

        monitor.check();

        @SuppressWarnings("unchecked")
        org.mockito.ArgumentCaptor<Object> events = org.mockito.ArgumentCaptor.forClass(Object.class);
        verify(relayGate).recoverTrip(eq("429 from 2 bots"), events.capture());
        assertEquals(java.util.List.of(java.util.Map.of("botId", "b1", "status", 429)), events.getValue());
        verify(relayGate, never()).raiseAlert(any(), any());    // recordTrip raised it
        verify(relayGate, never()).resolveAlert();
    }

    /**
     * The re-read found node-bot open: this /stats snapshot was taken just before
     * an admin re-armed. Nothing is written, nothing is raised, and with both
     * sides open the alert resolves.
     */
    @Test
    void aStaleTrippedSnapshotIsNeitherRecordedNorRaised() {
        when(relayGate.recoverTrip(any(), any())).thenReturn(RelayGateRecovery.OPEN);
        nodeTrippedButRecordOpen();

        monitor.check();

        verify(relayGate, never()).raiseAlert(any(), any());
        verify(relayGate).resolveAlert();
    }

    /** Still tripped by a trip from before the last re-arm (node missed it): not recorded, but alerted. */
    @Test
    void aTripOlderThanTheLastReArmIsAlertedNotRecorded() {
        when(relayGate.recoverTrip(any(), any())).thenReturn(RelayGateRecovery.STILL_TRIPPED);
        nodeTrippedButRecordOpen();

        monitor.check();

        verify(relayGate).raiseAlert(eq("429 from 2 bots"), any());
        verify(relayGate, never()).resolveAlert();
    }

    /** Mongo cannot be read: nothing is written on a guess, and the alert still goes up. */
    @Test
    void aTripIsNotPersistedWhenTheRecordCannotBeRead() {
        when(relayGate.state()).thenThrow(new RuntimeException("mongo down"));
        stats("""
                {"bots":[],"fcmConnections":2,"discord":{"enabled":false},
                 "relayGate":{"tripped":true,"reason":"r"}}
                """);

        monitor.check();

        verify(relayGate, never()).recoverTrip(any(), any());
        verify(relayGate).raiseAlert(eq("r"), any());
    }

    @Test
    void aFailedRecoveryStillRaises() {
        when(relayGate.recoverTrip(any(), any())).thenThrow(new RuntimeException("write failed"));
        stats("""
                {"bots":[],"fcmConnections":2,"discord":{"enabled":false},
                 "relayGate":{"tripped":true,"reason":"r"}}
                """);

        monitor.check();

        verify(relayGate).raiseAlert(eq("r"), any());
    }

    // ---- relay.gate-unread ---------------------------------------------------

    private void gateLoaded(boolean loaded) {
        stats("{\"bots\":[],\"fcmConnections\":2,\"discord\":{\"enabled\":false},"
                + "\"relayGate\":{\"tripped\":false,\"loaded\":" + loaded + "}}");
    }

    /** node-bot boots closed and retries every 30s; five minutes of that is a fault. */
    @Test
    void anUnreadGateIsAWarningAfterFiveMinutes() {
        gateLoaded(false);

        monitor.check();
        advance(Duration.ofMinutes(4));
        monitor.check();
        verify(router, never()).raise(eq("relay.gate-unread"), any(), anyString(), anyString());

        advance(Duration.ofMinutes(2));
        monitor.check();
        verify(router).raise(eq("relay.gate-unread"), eq(Alert.Severity.WARNING),
                eq("node-bot cannot read the relay gate state; relay bots are paused"), anyString());
    }

    @Test
    void anUnreadGateResolvesOnceLoaded() {
        gateLoaded(false);
        monitor.check();
        advance(HealthMonitor.GRACE_GATE_UNREAD.plusMinutes(1));
        monitor.check();

        gateLoaded(true);
        monitor.check();

        verify(router).clear("relay.gate-unread");
    }

    /** An older node-bot without `loaded`, or no /stats at all, is not this fault. */
    @Test
    void noLoadedFieldIsNotAnUnreadGate() {
        stats("""
                {"bots":[],"fcmConnections":2,"discord":{"enabled":false},"relayGate":{"tripped":false}}
                """);
        monitor.check();
        advance(Duration.ofHours(1));
        monitor.check();

        verify(router, never()).raise(eq("relay.gate-unread"), any(), anyString(), anyString());
    }

    /** node-bot lost the trip (it never arrived, say): the stored record still holds it up. */
    @Test
    void aStoredTripKeepsTheAlertUpWhileNodeSaysOpen() {
        storedGate = trippedGate("manual trip by Nils");

        monitor.check();

        verify(relayGate).raiseAlert("manual trip by Nils", 1_789_000_000_000L);
        verify(relayGate, never()).resolveAlert();
    }

    @Test
    void theGateAlertResolvesOnceBothSidesAreOpen() {
        stats("""
                {"bots":[],"fcmConnections":2,"discord":{"enabled":false},
                 "relayGate":{"tripped":false}}
                """);

        monitor.check();

        verify(relayGate).resolveAlert();
        verify(relayGate, never()).raiseAlert(any(), any());
    }

    /** Unable to see node-bot's side, the monitor must not declare the gate open. */
    @Test
    void theGateAlertIsNotResolvedWhileNodeIsUnreadable() {
        when(restTemplate.getForObject(contains("/stats"), eq(String.class)))
                .thenThrow(new RuntimeException("connection refused"));

        monitor.check();

        verify(relayGate, never()).resolveAlert();
    }
}
