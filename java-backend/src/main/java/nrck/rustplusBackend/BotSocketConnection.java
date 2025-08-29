package nrck.rustplusBackend;

import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PostConstruct;
import jakarta.websocket.*;
import nrck.rustplusBackend.model.BotInfo;
import nrck.rustplusBackend.service.RustPlusService;
import org.springframework.stereotype.Component;

import java.net.URI;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

@Component
@ClientEndpoint
public class BotSocketConnection {

    private static final String WS_URI = "ws://home.example.net:7090/ws"; // change to your websocket endpoint
    private Session userSession;
    private WebSocketContainer container;
    private final ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor();
    private final RustPlusService rustplusService;
    private boolean connecting = false;
    private final ObjectMapper mapper = new ObjectMapper();

    public BotSocketConnection(RustPlusService rustplusService) {
        this.rustplusService = rustplusService;
    }

    @PostConstruct
    public void init() {
        connect();
    }

    private void connect() {
        System.out.println("WEBSOCKET: Connecting...");
        if (connecting) return; // avoid multiple concurrent reconnect attempts
        connecting = true;

        scheduler.execute(() -> {
            try {
                container = ContainerProvider.getWebSocketContainer();
                container.connectToServer(this, new URI(WS_URI));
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
        this.userSession = session;
        System.out.println("Connected to " + session.getId());
    }

    @OnMessage
    public void onMessage(String message) {
        System.out.println("Received message: " + message);
        try {
            List<String> statuses = mapper.readValue(
                    message,
                    new com.fasterxml.jackson.core.type.TypeReference<List<String>>() {}
            );
            System.out.println("mapper worked");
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
        } else {
            //MAYBE WE HANDLE THIS IN FUTURE
        }
    }
}