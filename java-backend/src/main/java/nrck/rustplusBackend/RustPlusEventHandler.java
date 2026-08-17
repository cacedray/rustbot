package nrck.rustplusBackend;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import nrck.rustplusBackend.model.BotData;
import nrck.rustplusBackend.model.ClientConnectedEvent;
import nrck.rustplusBackend.model.SessionsRevokedEvent;
import nrck.rustplusBackend.service.DashboardStreamService;
import nrck.rustplusBackend.service.SessionService;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.TextWebSocketHandler;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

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
    private final SessionService sessionService;
    private final ObjectMapper objectMapper = new ObjectMapper();

    // A socket is the one credential in the system that is checked once and then
    // trusted for hours. Logging out, revoking sessions and banning an account
    // all bumped the document and left the stream running, so the sweep re-reads
    // every connected account and closes what no longer authenticates. The
    // revocation event closes it in the same second; this is the backstop for
    // every other way an account can go bad (deletion, a direct repository
    // write), and the reason the guarantee does not depend on remembering to
    // publish an event.
    static final long REVOCATION_SWEEP_MS = 30_000;

    // A "refresh" frame is 7 bytes to send and costs a bot-list rebuild plus a
    // node-bot round trip to serve, so an unthrottled loop on one socket was a
    // free lever on the whole stack. The SPA sends it on dashboard remount —
    // human-paced, nowhere near this floor.
    static final long REFRESH_MIN_INTERVAL_MS = 3_000;

    private final Map<String, Long> lastRefreshBySession = new ConcurrentHashMap<>();

    private ScheduledExecutorService sweeper;

    public RustPlusEventHandler(ApplicationEventPublisher eventPublisher,
                                DashboardStreamService dashboardStreamService,
                                SessionService sessionService) {
        this.eventPublisher = eventPublisher;
        this.dashboardStreamService = dashboardStreamService;
        this.sessionService = sessionService;
    }

    @PostConstruct
    void startRevocationSweep() {
        sweeper = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "ws-revocation-sweep");
            t.setDaemon(true);
            return t;
        });
        sweeper.scheduleWithFixedDelay(this::sweepRevokedSessions,
                REVOCATION_SWEEP_MS, REVOCATION_SWEEP_MS, TimeUnit.MILLISECONDS);
    }

    @PreDestroy
    void stopRevocationSweep() {
        if (sweeper != null) sweeper.shutdownNow();
    }

    @Override
    public void afterConnectionEstablished(WebSocketSession session) {
        String user = getUser(session);
        sessions.computeIfAbsent(user, k -> ConcurrentHashMap.newKeySet()).add(session);
        eventPublisher.publishEvent(new ClientConnectedEvent(this, session, user));
    }

    @Override
    public void afterConnectionClosed(WebSocketSession session, CloseStatus status) {
        forget(getUser(session), session);
        dashboardStreamService.dropSession(session);
        lastRefreshBySession.remove(session.getId());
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
            if (refreshAllowed(session)) {
                eventPublisher.publishEvent(new ClientConnectedEvent(this, session, getUser(session)));
            }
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

    /**
     * A typed envelope ({@code {"type": ...}}) to every open session of one
     * user — notifications ride this next to the dashboard frames.
     */
    public void sendEnvelopeToUser(String user, Object payload) {
        sendToUser(user, toJson(payload));
    }

    public List<String> getAllConnectedUsers() {
        return new ArrayList<>(sessions.keySet());
    }

    /**
     * Revocation reached us while the socket is open: close it now rather than
     * waiting up to {@link #REVOCATION_SWEEP_MS} for the sweep to notice.
     */
    @EventListener
    public void onSessionsRevoked(SessionsRevokedEvent event) {
        closeSessionsOf(event.getUsername(), event.getReason());
    }

    /**
     * Close every socket of an account whose token version no longer matches the
     * one its handshake was accepted at. Sockets minted AFTER the revoke (the
     * user logged back in on their own device) carry the new version and stay.
     */
    void closeSessionsOf(String username, String reason) {
        Set<WebSocketSession> userSessions = sessions.get(username);
        if (userSessions == null) return;
        Optional<Integer> live = sessionService.liveTokenVersion(username);
        for (WebSocketSession session : userSessions) {
            if (live.filter(v -> v.equals(tokenVersionOf(session))).isEmpty()) {
                closeRevoked(session, username, reason);
            }
        }
    }

    /**
     * Every connected account, re-read. One indexed lookup per connected USER
     * (not per socket), every 30s — the same order of cost as the dashboard
     * stream's own access re-check.
     */
    void sweepRevokedSessions() {
        try {
            for (String username : sessions.keySet()) {
                closeSessionsOf(username, "session revoked");
            }
        } catch (Exception e) {
            // A sweep that dies takes revocation enforcement with it for the rest
            // of the process lifetime, so it never throws into the executor.
            log.warn("websocket revocation sweep failed: {}", e.getMessage());
        }
    }

    private void closeRevoked(WebSocketSession session, String username, String reason) {
        log.info("closing websocket for {} ({})", username, reason);
        try {
            // 1008 policy violation: the SPA already treats any close as
            // "reconnect", and the reconnect fails its handshake because the
            // token is stale, which is exactly the intended end state.
            //
            // No monitor around this any more: SlowClientGuard's decorator holds
            // a close lock of its own that is independent of the flush lock, so a
            // revocation no longer has to wait out an in-flight write to reach a
            // socket that must be closed NOW.
            session.close(CloseStatus.POLICY_VIOLATION.withReason(reason));
        } catch (Exception e) {
            log.debug("close of revoked session {} failed: {}", session.getId(), e.getMessage());
        }
        // afterConnectionClosed normally does this, but a socket that is already
        // half-dead may never fire it — and leaving it in the maps would keep the
        // dashboard poll fetching snapshots for a viewer that must not have them.
        forget(username, session);
        dashboardStreamService.dropSession(session);
    }

    /**
     * True at most once per {@link #REFRESH_MIN_INTERVAL_MS} per socket. Dropped
     * frames are silently ignored rather than answered: a client that floods is
     * not owed a reply, and an error frame would be the same amplification in
     * the other direction.
     */
    boolean refreshAllowed(WebSocketSession session, long nowMs) {
        Long previous = lastRefreshBySession.get(session.getId());
        if (previous != null && nowMs - previous < REFRESH_MIN_INTERVAL_MS) return false;
        lastRefreshBySession.put(session.getId(), nowMs);
        return true;
    }

    private boolean refreshAllowed(WebSocketSession session) {
        return refreshAllowed(session, System.currentTimeMillis());
    }

    private void forget(String username, WebSocketSession session) {
        Set<WebSocketSession> userSessions = sessions.get(username);
        if (userSessions == null) return;
        userSessions.remove(session);
        if (userSessions.isEmpty()) sessions.remove(username, userSessions);
    }

    private Integer tokenVersionOf(WebSocketSession session) {
        Map<String, Object> attributes = session.getAttributes();
        Object version = attributes == null ? null : attributes.get(JwtHandshakeInterceptor.TOKEN_VERSION_ATTRIBUTE);
        return version instanceof Integer v ? v : null;
    }

    private void sendToUser(String user, String payload) {
        Set<WebSocketSession> userSessions = sessions.get(user);
        if (userSessions == null || payload == null) return;
        // One dead tab must not starve the user's other tabs.
        for (WebSocketSession session : userSessions) {
            send(session, payload);
        }
    }

    // Interleaved sends on one WebSocketSession are illegal, and this thread and
    // DashboardStreamService's poller may target the same socket at the same
    // moment. That used to be a per-session monitor here, which meant a status
    // push waited out however long the poller's write to a stalled client took.
    // SlowClientGuard's decorator does the serialising now, by QUEUEING rather
    // than blocking, so this path no longer waits on anyone.
    private void send(WebSocketSession session, String payload) {
        SlowClientGuard.send(session, payload);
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
        return (String) session.getAttributes().get(JwtHandshakeInterceptor.USER_ATTRIBUTE);
    }
}
