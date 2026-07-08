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
@ClientEndpoint
public class RustPlusAppWebsocketConnector {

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
        rustplusService.getRunningBots().forEach(rustplusService::startBot);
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