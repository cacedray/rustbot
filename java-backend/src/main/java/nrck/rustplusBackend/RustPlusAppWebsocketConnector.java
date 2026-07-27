package nrck.rustplusBackend;

import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PostConstruct;
import jakarta.websocket.*;
import nrck.rustplusBackend.observability.EventLog;
import nrck.rustplusBackend.service.CacheService;
import nrck.rustplusBackend.service.RustPlusService;
import nrck.rustplusBackend.service.UserService;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

import java.net.URI;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

@Component
@ClientEndpoint(configurator = RustPlusAppWebsocketConnector.ControlKeyConfigurator.class)
public class RustPlusAppWebsocketConnector {

    /**
     * Adds the shared control key to the websocket upgrade request — node-bot's
     * StatusSocket rejects the handshake without it.
     *
     * <p>The container instantiates a configurator reflectively with no arguments,
     * so the key cannot be injected; it is published to this static by the
     * constructor before the first connect. Safe because there is exactly one
     * connector bean and one node-bot to reach.
     */
    public static class ControlKeyConfigurator extends ClientEndpointConfig.Configurator {
        private static volatile String key = "";

        @Override
        public void beforeRequest(java.util.Map<String, List<String>> headers) {
            if (!key.isBlank()) {
                headers.put(AppConfig.CONTROL_KEY_HEADER, List.of(key));
            }
        }
    }

    // Was System.out.println. That matters beyond tidiness: the admin console's
    // backend tab reads a Logback appender on the ROOT logger, so anything printed
    // straight to stdout appeared in `docker logs` and NOWHERE in the panel — the
    // panel claimed to show what docker shows, and quietly did not.
    private static final Logger log = LoggerFactory.getLogger(RustPlusAppWebsocketConnector.class);

    private final BackendConfig.BotConfig botConfig;
    private Session userSession;
    private WebSocketContainer container;
    private final ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor();
    private final RustPlusService rustplusService;
    private boolean connecting = false;
    private final ObjectMapper mapper = new ObjectMapper();
    private final UserService userService;
    private final EventLog events;

    public RustPlusAppWebsocketConnector(RustPlusService rustplusService, BackendConfig.BotConfig botConfig, UserService userService, EventLog events) {
        this.rustplusService = rustplusService;
        this.botConfig = botConfig;
        this.userService = userService;
        this.events = events;
        ControlKeyConfigurator.key = botConfig.CONTROL_KEY() == null ? "" : botConfig.CONTROL_KEY();
    }

    @PostConstruct
    public void init() {
        connect();
    }

    private void connect() {
        // The guard comes FIRST now. It used to sit after the log line, so every
        // 5s retry printed "Connecting..." and then immediately returned — the
        // log said we were trying ten times more often than we were.
        if (connecting) return;
        connecting = true;
        log.info("RPA Connector: connecting to {}", botConfig.WS_URL());

        scheduler.execute(() -> {
            try {
                container = ContainerProvider.getWebSocketContainer();
                container.connectToServer(this, new URI(this.botConfig.WS_URL()));
            } catch (Exception e) {
                // Was swallowed entirely. This is the link the whole product runs
                // on, and "why can't it connect" was unanswerable from the logs:
                // a wrong URL, a refused handshake (control key) and a container
                // that is not up all looked identical, i.e. like nothing at all.
                log.warn("RPA Connector: connect failed ({}), retrying in 5s", e.toString());
                scheduleReconnect();
            } finally {
                connecting = false;
            }
        });
    }

    private void scheduleReconnect() {
        scheduler.schedule(this::connect, 5, TimeUnit.SECONDS);
    }

    @OnOpen
    public void onOpen(Session session) {
        log.info("RPA Connector: connected");
        events.event("noderuntime.connected").info();
        // Both restores fan out over a bounded pool now. They used to be sequential
        // loops of HTTP calls on this one thread, so a single slow call delayed
        // every tenant behind it — at exactly the moment the whole fleet is coming
        // back after a node-bot restart.
        rustplusService.restoreRunningBots();
        // Persisted per-user listener state (User.fcmListening) — not the in-memory
        // cache, which is empty after a backend restart and used to strand every
        // listener until users manually re-toggled.
        userService.restoreFCMListeners();
        this.userSession = session;
    }

    @OnMessage
    public void onMessage(String message) {
        try {
            List<String> statuses = mapper.readValue(
                    message,
                    new com.fasterxml.jackson.core.type.TypeReference<List<String>>() {}
            );
            rustplusService.handleBotUpdate(statuses);
        } catch (Exception e) {
            // Was an empty catch with a "//" in it. A status frame we cannot parse
            // means the dashboard's running-bot state is silently wrong, which is
            // indistinguishable from "nothing changed" — at debug because a noisy
            // peer must not be able to fill the log, but no longer invisible.
            log.debug("RPA Connector: unparseable status frame ({})", e.toString());
        }
    }

    @OnClose
    public void onClose(Session session, CloseReason reason) {
        this.userSession = null;
        // Logged at WARN: while this is down nothing can start, stop or drive a
        // single bot. It was previously silent, so the most consequential event in
        // the system left no trace at all and an outage had no start time.
        log.warn("RPA Connector: disconnected ({} {}), reconnecting in 5s",
                reason == null ? "?" : reason.getCloseCode(),
                reason == null ? "" : reason.getReasonPhrase());
        events.event("noderuntime.disconnected")
                .with("code", reason == null ? "?" : reason.getCloseCode().toString())
                .warn();
        scheduleReconnect();
    }

    @OnError
    public void onError(Session session, Throwable throwable) {
        log.warn("RPA Connector: websocket error ({})", String.valueOf(throwable));
        scheduleReconnect();
    }

    public void sendMessage(String message) {
        if (userSession != null && userSession.isOpen()) {
            userSession.getAsyncRemote().sendText(message);
        }
    }

    /** True when the node-bot app is connected (i.e. the bot runtime is up). */
    public boolean isConnected() {
        return userSession != null && userSession.isOpen();
    }
}