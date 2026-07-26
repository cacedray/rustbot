package nrck.rustplusBackend;

import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PostConstruct;
import jakarta.websocket.*;
import nrck.rustplusBackend.service.CacheService;
import nrck.rustplusBackend.service.RustPlusService;
import nrck.rustplusBackend.service.UserService;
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

    private final BackendConfig.BotConfig botConfig;
    private Session userSession;
    private WebSocketContainer container;
    private final ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor();
    private final RustPlusService rustplusService;
    private boolean connecting = false;
    private final ObjectMapper mapper = new ObjectMapper();
    private final UserService userService;

    public RustPlusAppWebsocketConnector(RustPlusService rustplusService, BackendConfig.BotConfig botConfig, UserService userService) {
        this.rustplusService = rustplusService;
        this.botConfig = botConfig;
        this.userService = userService;
        ControlKeyConfigurator.key = botConfig.CONTROL_KEY() == null ? "" : botConfig.CONTROL_KEY();
    }

    @PostConstruct
    public void init() {
        connect();
    }

    private void connect() {
        System.out.println("RPA Connector: Connecting...");
        if (connecting) return;
        connecting = true;

        scheduler.execute(() -> {
            try {
                container = ContainerProvider.getWebSocketContainer();
                container.connectToServer(this, new URI(this.botConfig.WS_URL()));
            } catch (Exception e) {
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
        System.out.println("RPA Connector: Connected!");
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
            //
        }
    }

    @OnClose
    public void onClose(Session session, CloseReason reason) {
        this.userSession = null;
        scheduleReconnect();
    }

    @OnError
    public void onError(Session session, Throwable throwable) {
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