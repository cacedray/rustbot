package nrck.rustplusBackend;

import com.fasterxml.jackson.databind.ObjectMapper;
import nrck.rustplusBackend.model.BotData;
import nrck.rustplusBackend.model.BotStatus;
import nrck.rustplusBackend.model.ClientConnectedEvent;
import nrck.rustplusBackend.service.RustPlusService;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.TextWebSocketHandler;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

@Component
public class RustPlusEventHandler extends TextWebSocketHandler {

    private final Map<String, WebSocketSession> sessions = new ConcurrentHashMap<>();
    private final ApplicationEventPublisher eventPublisher;

    public RustPlusEventHandler(ApplicationEventPublisher eventPublisher) {
        this.eventPublisher = eventPublisher;
    }

    @Override
    public void afterConnectionEstablished(WebSocketSession session) {
        String user = getUser(session);
        sessions.put(user, session);
        eventPublisher.publishEvent(new ClientConnectedEvent(this, session));
    }

    @Override
    public void afterConnectionClosed(WebSocketSession session, CloseStatus status) {
        String user = getUser(session);
        sessions.remove(user);
    }

    // App-level heartbeat: the SPA pings every 25s to keep NAT/proxy paths warm
    // and detect half-open sockets (see web/src/backendConnection/websocket.ts).
    // "refresh" re-sends the bot list on an already-open socket — the SPA asks
    // for it when the dashboard remounts (e.g. browser back from /admin),
    // since pushes otherwise only happen on connect and on status changes.
    @Override
    protected void handleTextMessage(WebSocketSession session, TextMessage message) throws IOException {
        String payload = message.getPayload();
        if ("ping".equals(payload)) {
            session.sendMessage(new TextMessage("pong"));
        } else if ("refresh".equals(payload)) {
            eventPublisher.publishEvent(new ClientConnectedEvent(this, session));
        }
    }

    public void sendUpdateToUser(String user, List<String> ids) throws IOException {
        WebSocketSession session = sessions.get(user);
        if (session != null && session.isOpen()) {
            session.sendMessage(new TextMessage(new ObjectMapper().writeValueAsString(ids)));
        }
    }

    private String getUser(WebSocketSession session) {
        return (String) session.getAttributes().get("user");
    }

    public List<String> getAllConnectedUsers() {
        return new ArrayList<>(sessions.keySet());
    }

    public void sendStatusUpdateToUser(String user, List<BotData> bots) {
        WebSocketSession session = sessions.get(user);
        if (session != null && session.isOpen()) {
            try {
                session.sendMessage(new TextMessage(new ObjectMapper().writeValueAsString(bots)));
            } catch (IOException e) {
                throw new RuntimeException(e);
            }
        }
    }
}
