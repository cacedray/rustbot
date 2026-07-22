package nrck.rustplusBackend;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import nrck.rustplusBackend.model.BotData;
import nrck.rustplusBackend.model.ClientConnectedEvent;
import nrck.rustplusBackend.service.DashboardStreamService;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.TextWebSocketHandler;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

@Component
public class RustPlusEventHandler extends TextWebSocketHandler {

    private static final Logger log = LoggerFactory.getLogger(RustPlusEventHandler.class);

    // username -> ALL of that user's open sessions. One entry per user used to
    // mean a second tab silently replaced the first, which then never received
    // another frame — a live-dashboard tab plus the normal dashboard tab is the
    // norm now, so every session gets fed.
    private final Map<String, Set<WebSocketSession>> sessions = new ConcurrentHashMap<>();
    private final ApplicationEventPublisher eventPublisher;
    private final DashboardStreamService dashboardStreamService;
    private final ObjectMapper objectMapper = new ObjectMapper();

    public RustPlusEventHandler(ApplicationEventPublisher eventPublisher,
                                DashboardStreamService dashboardStreamService) {
        this.eventPublisher = eventPublisher;
        this.dashboardStreamService = dashboardStreamService;
    }

    @Override
    public void afterConnectionEstablished(WebSocketSession session) {
        String user = getUser(session);
        sessions.computeIfAbsent(user, k -> ConcurrentHashMap.newKeySet()).add(session);
        eventPublisher.publishEvent(new ClientConnectedEvent(this, session));
    }

    @Override
    public void afterConnectionClosed(WebSocketSession session, CloseStatus status) {
        String user = getUser(session);
        Set<WebSocketSession> userSessions = sessions.get(user);
        if (userSessions != null) {
            userSessions.remove(session);
            if (userSessions.isEmpty()) sessions.remove(user, userSessions);
        }
        dashboardStreamService.dropSession(session);
    }

    // App-level heartbeat: the SPA pings every 25s to keep NAT/proxy paths warm
    // and detect half-open sockets (see web/src/backendConnection/websocket.ts).
    // "refresh" re-sends the bot list on an already-open socket — the SPA asks
    // for it when the dashboard remounts (e.g. browser back from /admin), since
    // pushes otherwise only happen on connect and on status changes. Everything
    // else is a JSON control message — today the live-dashboard subscribe pair.
    @Override
    protected void handleTextMessage(WebSocketSession session, TextMessage message) {
        String payload = message.getPayload();
        if ("ping".equals(payload)) {
            send(session, "pong");
            return;
        }
        if ("refresh".equals(payload)) {
            eventPublisher.publishEvent(new ClientConnectedEvent(this, session));
            return;
        }
        try {
            JsonNode msg = objectMapper.readTree(payload);
            String type = msg.path("type").asText("");
            String botId = msg.path("botId").asText(null);
            switch (type) {
                case "subscribe" -> dashboardStreamService.subscribe(session, getUser(session), botId);
                case "unsubscribe" -> dashboardStreamService.unsubscribe(session, botId);
                default -> log.debug("unknown ws message type: {}", type);
            }
        } catch (Exception e) {
            log.debug("unparseable ws message: {}", e.getMessage());
        }
    }

    public void sendUpdateToUser(String user, List<String> ids) {
        sendToUser(user, toJson(ids));
    }

    public void sendStatusUpdateToUser(String user, List<BotData> bots) {
        // Kept as a RAW JSON ARRAY on purpose: the SPA discriminates frames by
        // Array.isArray (array = bot list, object = typed envelope).
        sendToUser(user, toJson(bots));
    }

    public List<String> getAllConnectedUsers() {
        return new ArrayList<>(sessions.keySet());
    }

    private void sendToUser(String user, String payload) {
        Set<WebSocketSession> userSessions = sessions.get(user);
        if (userSessions == null || payload == null) return;
        // One dead tab must not starve the user's other tabs.
        for (WebSocketSession session : userSessions) {
            send(session, payload);
        }
    }

    // Sends are synchronized per session: DashboardStreamService's poller
    // thread may target the same socket concurrently, and one WebSocketSession
    // does not allow interleaved sends.
    private void send(WebSocketSession session, String payload) {
        if (session == null || !session.isOpen()) return;
        try {
            synchronized (session) {
                session.sendMessage(new TextMessage(payload));
            }
        } catch (Exception e) {
            log.debug("ws send to {} failed: {}", session.getId(), e.getMessage());
        }
    }

    private String toJson(Object value) {
        try {
            return objectMapper.writeValueAsString(value);
        } catch (Exception e) {
            log.warn("ws payload serialization failed: {}", e.getMessage());
            return null;
        }
    }

    private String getUser(WebSocketSession session) {
        return (String) session.getAttributes().get("user");
    }
}
