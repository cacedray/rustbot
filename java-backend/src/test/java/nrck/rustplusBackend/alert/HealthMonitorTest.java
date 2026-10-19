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

    private AlertRouter router;
    private RustPlusAppWebsocketConnector connector;
    private RestTemplate restTemplate;
    private UserRepository userRepository;
    private BotRepository botRepository;

    /** Lets a test move the clock past a grace period without sleeping for 20 minutes. */
    private Instant now = Instant.parse("2026-07-27T12:00:00Z");

    private HealthMonitor monitor;

    /** Game servers ("ip:port") whose Rust+ port refuses the probe; everything else answers. */
    private final java.util.Set<String> offlineServers = new java.util.HashSet<>();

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

        when(connector.isConnected()).thenReturn(true);
        when(userRepository.count()).thenReturn(8L);
        when(userRepository.countExpectedFcmListeners()).thenReturn(2L);
        when(botRepository.findAllById(any())).thenReturn(java.util.List.of());

        monitor = new HealthMonitor(router, connector, restTemplate,
                new BackendConfig.BotConfig("http://node:2266", "ws://node:7090/ws", "key"),
                userRepository, botRepository) {
            @Override Instant now() { return now; }
            @Override boolean gameServerReachable(String hostPort) {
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
}
