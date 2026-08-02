package nrck.rustplusBackend;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.WebSocketMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.adapter.NativeWebSocketSession;
import org.springframework.web.socket.handler.ConcurrentWebSocketSessionDecorator;
import org.springframework.web.socket.handler.SessionLimitExceededException;
import org.springframework.web.socket.handler.WebSocketHandlerDecorator;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * One slow browser tab must not be everyone else's problem.
 *
 * <p>Every /ws frame used to be a RAW blocking {@code sendMessage} taken under a
 * per-session monitor. Two thread classes write to these sockets: the single
 * {@code dashboard-stream} thread that serves EVERY watched bot, and the
 * event/HTTP threads that push bot-list changes. Neither had a send-time limit,
 * a buffer limit, or an async path — so a viewer whose TCP receive window was
 * full (a suspended tab, a phone in a lift) held the writing thread inside
 * Tomcat's blocking write for its default of <b>20 seconds</b>, and every other
 * viewer of every other bot stopped receiving for that whole time. Latency bug
 * at five users, outage at fifty.
 *
 * <p>Two independent things fix that, and both are needed because they cover
 * different cases:
 *
 * <ol>
 *   <li><b>{@link ConcurrentWebSocketSessionDecorator} around every session.</b>
 *       A thread that finds a send already in progress queues its frame and
 *       returns instead of blocking, so the status pushes never pile up behind
 *       the dashboard poller again. It also caps how much may sit queued, and
 *       raises {@link SessionLimitExceededException} once a client is measurably
 *       not keeping up.</li>
 *   <li><b>A per-socket cap on Tomcat's blocking write.</b> The decorator alone
 *       does NOT save the first thread in: whoever wins the flush lock still
 *       performs the blocking write itself, and with a single poller thread
 *       there is no second sender to notice the stall. Verified against
 *       tomcat-embed-websocket 10.1.44: {@code WsRemoteEndpointImplBase} reads
 *       {@link #TOMCAT_BLOCKING_SEND_TIMEOUT} off the native session's user
 *       properties on EVERY send (not once at construction), and throws
 *       SocketTimeoutException when it expires. Setting it here therefore
 *       bounds how long any one socket can hold the shared thread.</li>
 * </ol>
 *
 * <p>The wrapping happens at the HANDLER level rather than in
 * afterConnectionEstablished alone, because session identity is used as a map
 * key in three places ({@code RustPlusEventHandler.sessions}, the dashboard
 * subscriber sets, the refresh budget). Spring hands the RAW session to every
 * later callback, so wrapping without also substituting the session on
 * handleMessage/afterConnectionClosed would leave close events unable to find
 * what connect registered, and dead sockets would be fed forever.
 */
public class SlowClientGuard extends WebSocketHandlerDecorator {

    private static final Logger log = LoggerFactory.getLogger(SlowClientGuard.class);

    /**
     * Tomcat's blocking write timeout, in ms, as a session user property. Must
     * be a {@link Long}: Tomcat's {@code instanceof Long} test silently falls
     * back to the 20s default for an Integer.
     */
    static final String TOMCAT_BLOCKING_SEND_TIMEOUT = "org.apache.tomcat.websocket.BLOCKING_SEND_TIMEOUT";

    private final int sendTimeLimitMs;
    private final int bufferSizeLimitBytes;

    /** Raw session id -> the decorator handed to the delegate handler. */
    private final Map<String, WebSocketSession> decorated = new ConcurrentHashMap<>();

    public SlowClientGuard(WebSocketHandler delegate, int sendTimeLimitMs, int bufferSizeLimitBytes) {
        super(delegate);
        this.sendTimeLimitMs = sendTimeLimitMs;
        this.bufferSizeLimitBytes = bufferSizeLimitBytes;
    }

    @Override
    public void afterConnectionEstablished(WebSocketSession session) throws Exception {
        // 0 or less disarms the guard entirely (ws.send-time-limit-ms=0): a
        // restart-level way back to the old behaviour if the limits ever turn
        // out to close healthy sockets in the field.
        if (sendTimeLimitMs <= 0) {
            super.afterConnectionEstablished(session);
            return;
        }
        capBlockingWrite(session);
        WebSocketSession wrapped =
                new ConcurrentWebSocketSessionDecorator(session, sendTimeLimitMs, bufferSizeLimitBytes);
        decorated.put(session.getId(), wrapped);
        super.afterConnectionEstablished(wrapped);
    }

    @Override
    public void handleMessage(WebSocketSession session, WebSocketMessage<?> message) throws Exception {
        super.handleMessage(sessionFor(session), message);
    }

    @Override
    public void handleTransportError(WebSocketSession session, Throwable exception) throws Exception {
        super.handleTransportError(sessionFor(session), exception);
    }

    @Override
    public void afterConnectionClosed(WebSocketSession session, CloseStatus closeStatus) throws Exception {
        WebSocketSession wrapped = decorated.remove(session.getId());
        super.afterConnectionClosed(wrapped != null ? wrapped : session, closeStatus);
    }

    private WebSocketSession sessionFor(WebSocketSession raw) {
        WebSocketSession wrapped = decorated.get(raw.getId());
        return wrapped != null ? wrapped : raw;
    }

    /**
     * Cap how long ONE blocking write may hold a shared thread. Best-effort by
     * design: a container that is not Tomcat, or a session that exposes no
     * native one, simply keeps its own default rather than failing a handshake
     * over a tuning knob.
     */
    private void capBlockingWrite(WebSocketSession session) {
        try {
            if (session instanceof NativeWebSocketSession nativeSession
                    && nativeSession.getNativeSession() instanceof jakarta.websocket.Session ws) {
                ws.getUserProperties().put(TOMCAT_BLOCKING_SEND_TIMEOUT, (long) sendTimeLimitMs);
            }
        } catch (Exception e) {
            log.debug("could not cap the blocking write timeout on {}: {}", session.getId(), e.getMessage());
        }
    }

    /**
     * The one way anything in this backend writes to a browser socket.
     *
     * <p>Returns false when the frame did not go and this socket is finished —
     * callers stop feeding it. A client that blew its limits is CLOSED here
     * rather than merely skipped, because an open-but-unfed socket is fed again
     * on the next tick and the stall repeats forever. Any other send failure
     * also closes: the frame is lost and the socket's protocol state is no
     * longer known. The SPA reconnects on any close, so the cost of being wrong
     * is one reconnect.
     *
     * <p>No {@code synchronized} here on purpose. Per-session serialisation is
     * the decorator's job now (it queues rather than blocks), and taking the
     * monitor would hand a stalled client the ability to block every other
     * writer again — which is the entire bug this class exists for.
     */
    public static boolean send(WebSocketSession session, String payload) {
        if (session == null || payload == null || !session.isOpen()) return false;
        try {
            session.sendMessage(new TextMessage(payload));
            return true;
        } catch (SessionLimitExceededException e) {
            log.info("closing websocket {}: {}", session.getId(), e.getMessage());
            close(session, e.getStatus() != null ? e.getStatus() : CloseStatus.SESSION_NOT_RELIABLE);
            return false;
        } catch (Exception e) {
            log.debug("ws send to {} failed: {}", session.getId(), e.getMessage());
            close(session, CloseStatus.SESSION_NOT_RELIABLE);
            return false;
        }
    }

    private static void close(WebSocketSession session, CloseStatus status) {
        try {
            session.close(status);
        } catch (Exception e) {
            log.debug("close of {} failed: {}", session.getId(), e.getMessage());
        }
    }
}
