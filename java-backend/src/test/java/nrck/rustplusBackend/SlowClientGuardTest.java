package nrck.rustplusBackend;

import org.junit.jupiter.api.Test;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.WebSocketMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.adapter.standard.StandardWebSocketSession;
import org.springframework.web.socket.handler.ConcurrentWebSocketSessionDecorator;
import org.springframework.web.socket.handler.SessionLimitExceededException;

import java.io.IOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

/**
 * The guard that stops one stalled browser tab holding the thread that serves
 * every watched bot. Two things are load-bearing and neither is obvious from
 * reading the class: the session object must stay the SAME across every
 * callback (it is a map key in three places), and Tomcat's write timeout must
 * be written as a Long or it silently keeps its 20 second default.
 */
class SlowClientGuardTest {

    /** Records the session object handed to each delegate callback. */
    private static class Recorder implements WebSocketHandler {
        final List<WebSocketSession> connected = new ArrayList<>();
        final List<WebSocketSession> messaged = new ArrayList<>();
        final List<WebSocketSession> closed = new ArrayList<>();

        @Override public void afterConnectionEstablished(WebSocketSession session) { connected.add(session); }
        @Override public void handleMessage(WebSocketSession session, WebSocketMessage<?> message) { messaged.add(session); }
        @Override public void handleTransportError(WebSocketSession session, Throwable exception) { }
        @Override public void afterConnectionClosed(WebSocketSession session, CloseStatus status) { closed.add(session); }
        @Override public boolean supportsPartialMessages() { return false; }
    }

    private WebSocketSession openSession(String id) {
        WebSocketSession session = mock(WebSocketSession.class);
        when(session.getId()).thenReturn(id);
        when(session.isOpen()).thenReturn(true);
        return session;
    }

    /**
     * Spring hands the RAW session to every callback after the handshake. If the
     * guard wrapped on connect and passed the raw one to close, the close would
     * not match what connect registered: the socket would stay in the subscriber
     * sets and be fed forever.
     */
    @Test
    void everyCallbackSeesTheOneWrappedSession() throws Exception {
        Recorder delegate = new Recorder();
        SlowClientGuard guard = new SlowClientGuard(delegate, 5000, 1024);
        WebSocketSession raw = openSession("s1");

        guard.afterConnectionEstablished(raw);
        guard.handleMessage(raw, new TextMessage("ping"));
        guard.afterConnectionClosed(raw, CloseStatus.NORMAL);

        WebSocketSession wrapped = delegate.connected.get(0);
        assertInstanceOf(ConcurrentWebSocketSessionDecorator.class, wrapped);
        assertNotSame(raw, wrapped);
        assertSame(wrapped, delegate.messaged.get(0));
        assertSame(wrapped, delegate.closed.get(0));
    }

    /** One entry per open socket, and none per closed one. */
    @Test
    void closingForgetsTheWrapper() throws Exception {
        Recorder delegate = new Recorder();
        SlowClientGuard guard = new SlowClientGuard(delegate, 5000, 1024);
        WebSocketSession raw = openSession("s1");

        guard.afterConnectionEstablished(raw);
        guard.afterConnectionClosed(raw, CloseStatus.NORMAL);
        guard.handleMessage(raw, new TextMessage("ping"));

        assertSame(raw, delegate.messaged.get(0));
    }

    /**
     * The decorator only saves threads that arrive at a socket someone else is
     * already writing to. The FIRST thread in does the blocking write itself, so
     * the cap on that write is what bounds how long one client can hold the
     * shared fan-out thread.
     */
    @Test
    void theBlockingWriteTimeoutIsCappedOnTheNativeSessionAsALong() throws Exception {
        jakarta.websocket.Session nativeSession = mock(jakarta.websocket.Session.class);
        Map<String, Object> userProperties = new HashMap<>();
        when(nativeSession.getUserProperties()).thenReturn(userProperties);
        StandardWebSocketSession session = mock(StandardWebSocketSession.class);
        when(session.getId()).thenReturn("s1");
        when(session.getNativeSession()).thenReturn(nativeSession);

        new SlowClientGuard(new Recorder(), 5000, 1024).afterConnectionEstablished(session);

        Object timeout = userProperties.get(SlowClientGuard.TOMCAT_BLOCKING_SEND_TIMEOUT);
        // Tomcat tests `instanceof Long` and keeps its 20s default for anything
        // else, an Integer included — so the type is the assertion that matters.
        assertInstanceOf(Long.class, timeout);
        assertEquals(5000L, timeout);
    }

    /** A container that is not Tomcat must not fail a handshake over a tuning knob. */
    @Test
    void aSessionWithNoNativeOneStillConnects() throws Exception {
        Recorder delegate = new Recorder();
        WebSocketSession raw = openSession("s1");

        new SlowClientGuard(delegate, 5000, 1024).afterConnectionEstablished(raw);

        assertEquals(1, delegate.connected.size());
        assertInstanceOf(ConcurrentWebSocketSessionDecorator.class, delegate.connected.get(0));
    }

    /**
     * Closing is the point. A client that blew its limits and is merely skipped
     * gets fed again on the next 2s tick, and stalls the fan-out again.
     */
    @Test
    void aClientOverItsLimitIsClosedNotJustSkipped() throws Exception {
        WebSocketSession session = openSession("slow");
        doThrow(new SessionLimitExceededException("send time exceeded", CloseStatus.SESSION_NOT_RELIABLE))
                .when(session).sendMessage(any());

        assertFalse(SlowClientGuard.send(session, "{}"));
        verify(session).close(CloseStatus.SESSION_NOT_RELIABLE);
    }

    /** Including the timeout Tomcat raises when the capped blocking write expires. */
    @Test
    void aFailedWriteAlsoEndsTheSocket() throws Exception {
        WebSocketSession session = openSession("broken");
        doThrow(new IOException("connection reset")).when(session).sendMessage(any());

        assertFalse(SlowClientGuard.send(session, "{}"));
        verify(session).close(CloseStatus.SESSION_NOT_RELIABLE);
    }

    @Test
    void aHealthySendClosesNothing() throws Exception {
        WebSocketSession session = openSession("ok");

        assertTrue(SlowClientGuard.send(session, "{\"type\":\"dashboard\"}"));

        verify(session).sendMessage(new TextMessage("{\"type\":\"dashboard\"}"));
        verify(session, never()).close(any());
    }

    @Test
    void nothingIsSentToAClosedOrMissingSession() throws Exception {
        assertFalse(SlowClientGuard.send(null, "{}"));

        WebSocketSession closed = mock(WebSocketSession.class);
        when(closed.isOpen()).thenReturn(false);

        assertFalse(SlowClientGuard.send(closed, "{}"));
        assertFalse(SlowClientGuard.send(openSession("ok"), null));
        verify(closed, never()).sendMessage(any());
    }

    /** ws.send-time-limit-ms=0 is the way back to raw sends without a release. */
    @Test
    void aZeroLimitDisarmsTheWrapping() throws Exception {
        Recorder delegate = new Recorder();
        WebSocketSession raw = openSession("s1");

        new SlowClientGuard(delegate, 0, 1024).afterConnectionEstablished(raw);

        assertSame(raw, delegate.connected.get(0));
    }
}
