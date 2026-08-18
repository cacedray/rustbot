package nrck.rustplusBackend.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.JwtHandshakeInterceptor;
import nrck.rustplusBackend.SlowClientGuard;
import nrck.rustplusBackend.model.ChatLog;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestTemplate;
import org.springframework.web.socket.WebSocketSession;

import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/**
 * Live-dashboard fan-out: browser sessions subscribe to a botId over the /ws
 * channel; while at least one subscriber exists, ONE 2s poll of the node-bot's
 * in-memory snapshot feeds every subscriber (five viewers of a shared bot =
 * still one poll, and the node read itself costs zero Rust+ API tokens). The
 * poll stops the moment the last viewer leaves.
 *
 * Deliberately independent of RustPlusService: its access gates are private,
 * and depending on it would close a bean cycle (RustPlusService ->
 * RustPlusEventHandler -> this). The access rule is re-stated here from the
 * repositories: admin authority, or owner/allowedUsers on the bot doc.
 */
@Service
public class DashboardStreamService {

    static final long POLL_MS = 2000;
    // Chat rows attached to every envelope — enough for the Command Log panel;
    // history/paging stays an admin feature.
    static final int CHAT_ROWS = 30;

    private final BotRepository botRepository;
    private final UserRepository userRepository;
    private final ChatLogService chatLogService;
    private final SessionService sessionService;
    private final RestTemplate restTemplate;
    private final BackendConfig.BotConfig botConfig;
    private final BotAccessPolicy accessPolicy;
    private final ObjectMapper objectMapper = new ObjectMapper();

    private final Map<String, Set<WebSocketSession>> subscribersByBot = new ConcurrentHashMap<>();
    private final ScheduledExecutorService poller = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "dashboard-stream");
        t.setDaemon(true);
        return t;
    });
    private ScheduledFuture<?> pollTask; // guarded by this

    public DashboardStreamService(BotRepository botRepository, UserRepository userRepository,
                                  ChatLogService chatLogService, SessionService sessionService,
                                  RestTemplate restTemplate, BackendConfig.BotConfig botConfig,
                                  BotAccessPolicy accessPolicy) {
        this.botRepository = botRepository;
        this.userRepository = userRepository;
        this.chatLogService = chatLogService;
        this.sessionService = sessionService;
        this.restTemplate = restTemplate;
        this.botConfig = botConfig;
        this.accessPolicy = accessPolicy;
    }

    public void subscribe(WebSocketSession session, String username, String botId) {
        if (botId == null || botId.isBlank()) return;
        if (!mayStream(session, username, botId)) {
            send(session, buildEnvelope(botId, null, null, "forbidden"));
            return;
        }
        subscribersByBot.computeIfAbsent(botId, k -> ConcurrentHashMap.newKeySet()).add(session);
        ensurePolling();
        // Immediate first push, off the WS thread — the viewer never waits out
        // the poll interval for its first frame.
        poller.execute(() -> pushSnapshot(botId, Set.of(session)));
    }

    public void unsubscribe(WebSocketSession session, String botId) {
        if (botId == null) return;
        Set<WebSocketSession> subs = subscribersByBot.get(botId);
        if (subs != null) {
            subs.remove(session);
            if (subs.isEmpty()) subscribersByBot.remove(botId, subs);
        }
        stopPollingIfIdle();
    }

    /** WS closed: forget this session everywhere (called by the event handler). */
    public void dropSession(WebSocketSession session) {
        subscribersByBot.values().forEach(subs -> subs.remove(session));
        subscribersByBot.entrySet().removeIf(e -> e.getValue().isEmpty());
        stopPollingIfIdle();
    }

    // The role ACL's canView (owner / whitelist / admin / sticky friend-trust-
    // admin share / wipe-auth while on the team, see BotAccessPolicy) — the WS
    // path only carries a username (handshake attribute), not an Authentication.
    // The policy component is what lets this stay independent of RustPlusService
    // (the bean-cycle note above).
    boolean hasDashboardAccess(String username, String botId) {
        return userRepository.findByUsername(username).map(user ->
                botRepository.findById(botId)
                        .map(bot -> accessPolicy.canView(bot, user))
                        .orElse(false))
                .orElse(false);
    }

    /**
     * The full gate for one socket: the SHARE must still be granted, and the
     * ACCOUNT behind the socket must still be good. Only the first half used to
     * be re-checked, so "log out everywhere" and an admin ban both left the live
     * view streaming — the handshake attribute they were trusting outlives the
     * token it came from. The token version is compared against the account's
     * live one, so a stolen token that was revoked loses the stream even though
     * its user document is still perfectly valid.
     */
    private boolean mayStream(WebSocketSession session, String username, String botId) {
        return sessionService.isSessionCurrent(username, handshakeTokenVersion(session))
                && hasDashboardAccess(username, botId);
    }

    private Integer handshakeTokenVersion(WebSocketSession session) {
        Map<String, Object> attributes = session.getAttributes();
        Object version = attributes == null ? null : attributes.get(JwtHandshakeInterceptor.TOKEN_VERSION_ATTRIBUTE);
        return version instanceof Integer v ? v : null;
    }

    /**
     * A bot's team membership changed (node roster push): re-check that bot's
     * subscribers NOW instead of on the ~30s sweep, so a wipe-auth viewer who
     * just left the team loses the live view with the team, not half a minute
     * later. Sticky friend/trust/admin shares stay. Off the event thread —
     * the checks are repository reads.
     */
    @org.springframework.context.event.EventListener
    public void onRosterChanged(nrck.rustplusBackend.model.BotRosterChangedEvent event) {
        Set<WebSocketSession> subs = subscribersByBot.get(event.getBotId());
        if (subs == null || subs.isEmpty()) return;
        poller.execute(() -> {
            subs.removeIf(session -> {
                String username = (String) session.getAttributes()
                        .get(JwtHandshakeInterceptor.USER_ATTRIBUTE);
                return username == null || !mayStream(session, username, event.getBotId());
            });
            subscribersByBot.entrySet().removeIf(e -> e.getValue().isEmpty());
        });
    }

    private synchronized void ensurePolling() {
        if (pollTask == null || pollTask.isCancelled()) {
            pollTask = poller.scheduleAtFixedRate(this::tick, POLL_MS, POLL_MS, TimeUnit.MILLISECONDS);
        }
    }

    private synchronized void stopPollingIfIdle() {
        if (subscribersByBot.isEmpty() && pollTask != null) {
            pollTask.cancel(false);
            pollTask = null;
        }
    }

    boolean isPolling() {
        synchronized (this) {
            return pollTask != null && !pollTask.isCancelled();
        }
    }

    Set<WebSocketSession> subscribersOf(String botId) {
        return subscribersByBot.getOrDefault(botId, Set.of());
    }

    // Access was checked ONLY at subscribe time, so revoking a user's share (or
    // disabling the account) left an already-open live view streaming that
    // team's positions until the tab closed. Re-verify each subscriber against
    // the database every ~30s; the check reads the same repositories subscribe
    // does, so cost is a handful of indexed reads per open dashboard.
    //
    // Dropping the subscriber is all this does even for a revoked ACCOUNT: the
    // socket itself belongs to RustPlusEventHandler, whose sweep closes it on
    // the same cadence. Un-sharing one bot must not kill a session that is still
    // legitimately watching another.
    static final int ACCESS_RECHECK_TICKS = 15;
    private int tickCount = 0;

    void tick() {
        boolean recheckAccess = ++tickCount % ACCESS_RECHECK_TICKS == 0;
        for (Map.Entry<String, Set<WebSocketSession>> e : subscribersByBot.entrySet()) {
            if (recheckAccess) {
                e.getValue().removeIf(session -> {
                    String username = (String) session.getAttributes()
                            .get(JwtHandshakeInterceptor.USER_ATTRIBUTE);
                    return username == null || !mayStream(session, username, e.getKey());
                });
            }
            if (!e.getValue().isEmpty()) pushSnapshot(e.getKey(), e.getValue());
        }
        if (recheckAccess) {
            subscribersByBot.entrySet().removeIf(entry -> entry.getValue().isEmpty());
        }
    }

    private void pushSnapshot(String botId, Set<WebSocketSession> targets) {
        String envelope;
        try {
            String body = restTemplate.getForObject(
                    botConfig.REST_URL() + "/bots/dashboard?botId=" + botId, String.class);
            // node answers JSON null while the bot isn't running.
            JsonNode snapshot = body == null ? null : objectMapper.readTree(body);
            if (snapshot == null || snapshot.isNull()) {
                envelope = buildEnvelope(botId, null, recentChat(botId), "bot-offline");
            } else {
                envelope = buildEnvelope(botId, snapshot, recentChat(botId), null);
            }
        } catch (Exception ex) {
            envelope = buildEnvelope(botId, null, null, "node-unreachable");
        }
        for (WebSocketSession session : targets) {
            if (!send(session, envelope)) {
                // Dead socket that never fired a proper close — stop feeding it.
                dropSession(session);
            }
        }
    }

    // Recent transcript rows for the Command Log panel. Best-effort: a Mongo
    // blip must not kill the push (the client just keeps its current rows).
    private JsonNode recentChat(String botId) {
        try {
            List<ChatLog> rows = chatLogService.recent(botId, CHAT_ROWS, null).getBody();
            return rows == null ? null : objectMapper.valueToTree(rows);
        } catch (Exception e) {
            return null;
        }
    }

    String buildEnvelope(String botId, JsonNode snapshot, JsonNode chat, String error) {
        ObjectNode node = objectMapper.createObjectNode();
        node.put("type", "dashboard");
        node.put("botId", botId);
        if (snapshot == null) node.putNull("snapshot"); else node.set("snapshot", snapshot);
        if (chat != null) node.set("chat", chat);
        if (error != null) node.put("error", error);
        return node.toString();
    }

    // This is the thread that serves EVERY watched bot, so the send it makes has
    // to be the bounded one. SlowClientGuard wraps every session on connect: a
    // frame that cannot be written inside the send-time limit ends that socket
    // instead of holding this thread — it used to be a raw blocking write under
    // a per-session monitor, worth up to Tomcat's 20s default, during which no
    // other viewer of any other bot received anything.
    private boolean send(WebSocketSession session, String payload) {
        return SlowClientGuard.send(session, payload);
    }
}
