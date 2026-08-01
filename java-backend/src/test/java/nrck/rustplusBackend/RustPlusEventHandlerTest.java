package nrck.rustplusBackend;

import nrck.rustplusBackend.model.SessionsRevokedEvent;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.UserRepository;
import nrck.rustplusBackend.service.DashboardStreamService;
import nrck.rustplusBackend.service.SessionService;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.WebSocketSession;

import java.util.HashMap;
import java.util.Map;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;

/**
 * The socket is the one credential in the stack that is checked once and then
 * trusted for hours: nothing in the backend ever called session.close(), so
 * "log out everywhere" and an admin ban bumped the user document while the live
 * dashboard kept streaming team positions, map markers and chat to the revoked
 * token. These are the two things that end it — the announcement, and the sweep
 * that does not depend on the announcement.
 */
class RustPlusEventHandlerTest {

    private UserRepository userRepository;
    private DashboardStreamService dashboardStreamService;
    private RustPlusEventHandler handler;

    @BeforeEach
    void setUp() {
        userRepository = mock(UserRepository.class);
        dashboardStreamService = mock(DashboardStreamService.class);
        handler = new RustPlusEventHandler(mock(ApplicationEventPublisher.class), dashboardStreamService,
                new SessionService(userRepository, mock(ApplicationEventPublisher.class),
                        mock(org.springframework.data.mongodb.core.MongoTemplate.class)));
    }

    private User user(String username) {
        User user = new User();
        user.setId("id-" + username);
        user.setUsername(username);
        when(userRepository.findByUsername(username)).thenReturn(Optional.of(user));
        return user;
    }

    /** A connected socket, as the handshake leaves it. */
    private WebSocketSession connect(String username, Integer tokenVersion) {
        WebSocketSession session = mock(WebSocketSession.class);
        when(session.isOpen()).thenReturn(true);
        when(session.getId()).thenReturn("s-" + System.identityHashCode(session));
        Map<String, Object> attributes = new HashMap<>();
        attributes.put(JwtHandshakeInterceptor.USER_ATTRIBUTE, username);
        if (tokenVersion != null) attributes.put(JwtHandshakeInterceptor.TOKEN_VERSION_ATTRIBUTE, tokenVersion);
        when(session.getAttributes()).thenReturn(attributes);
        handler.afterConnectionEstablished(session);
        return session;
    }

    @Test
    void revocationClosesTheStaleSocketAndLeavesTheReplacementAlone() throws Exception {
        User user = user("nils");
        WebSocketSession stale = connect("nils", 0);

        // "Log out everywhere", then log back in on this device: the new socket
        // carries the new version and must survive the same sweep.
        user.setTokenVersion(1);
        WebSocketSession fresh = connect("nils", 1);

        handler.onSessionsRevoked(new SessionsRevokedEvent(this, "nils", "sessions revoked"));

        verify(stale).close(any(CloseStatus.class));
        verify(fresh, never()).close(any());
        verify(dashboardStreamService).dropSession(stale);
        assertEquals(1, handler.getAllConnectedUsers().size());
    }

    @Test
    void banClosesEveryOneOfThatAccountsSockets() throws Exception {
        User user = user("nils");
        WebSocketSession tab = connect("nils", 0);
        WebSocketSession liveView = connect("nils", 0);
        user("innocent");
        WebSocketSession bystander = connect("innocent", 0);

        user.setEnabled(false);
        handler.sweepRevokedSessions();

        verify(tab).close(any(CloseStatus.class));
        verify(liveView).close(any(CloseStatus.class));
        verify(bystander, never()).close(any());
        assertEquals(java.util.List.of("innocent"), handler.getAllConnectedUsers());
    }

    /**
     * The sweep is the backstop for revocations that never publish an event —
     * an account deleted straight out from under an open socket, for one.
     */
    @Test
    void sweepClosesSocketsOfAnAccountThatNoLongerExists() throws Exception {
        user("nils");
        WebSocketSession session = connect("nils", 0);
        when(userRepository.findByUsername("nils")).thenReturn(Optional.empty());

        handler.sweepRevokedSessions();

        verify(session).close(any(CloseStatus.class));
        assertTrue(handler.getAllConnectedUsers().isEmpty());
    }

    @Test
    void healthySessionsSurviveTheSweep() throws Exception {
        user("nils").setTokenVersion(4);
        WebSocketSession session = connect("nils", 4);

        handler.sweepRevokedSessions();

        verify(session, never()).close(any());
        assertEquals(java.util.List.of("nils"), handler.getAllConnectedUsers());
    }

    /**
     * "refresh" is 7 client-controlled bytes that cost a bot-list rebuild and a
     * blocking node-bot round trip. Unthrottled, one socket in a loop was a free
     * lever on the whole stack.
     */
    @Test
    void refreshIsThrottledPerSocket() {
        user("nils");
        WebSocketSession session = connect("nils", 0);

        assertTrue(handler.refreshAllowed(session, 10_000));
        assertFalse(handler.refreshAllowed(session, 10_001));
        assertFalse(handler.refreshAllowed(session, 10_000 + RustPlusEventHandler.REFRESH_MIN_INTERVAL_MS - 1));
        assertTrue(handler.refreshAllowed(session, 10_000 + RustPlusEventHandler.REFRESH_MIN_INTERVAL_MS));
    }

    /** The budget is per socket, so one busy tab cannot mute another. */
    @Test
    void refreshBudgetIsNotSharedBetweenSockets() {
        user("nils");
        WebSocketSession first = connect("nils", 0);
        WebSocketSession second = connect("nils", 0);

        assertTrue(handler.refreshAllowed(first, 10_000));
        assertTrue(handler.refreshAllowed(second, 10_000));
        assertFalse(handler.refreshAllowed(first, 10_100));
    }

    /** Session ids are reused by nobody, but the map must not grow forever. */
    @Test
    void closingASocketForgetsItsRefreshBudget() {
        user("nils");
        WebSocketSession session = connect("nils", 0);
        assertTrue(handler.refreshAllowed(session, 10_000));

        handler.afterConnectionClosed(session, CloseStatus.NORMAL);

        assertTrue(handler.refreshAllowed(session, 10_100));
    }

    /**
     * A sweep that throws would take revocation enforcement down for the rest of
     * the process lifetime, since the executor drops a task that raises.
     */
    @Test
    void sweepSurvivesARepositoryFailure() {
        user("nils");
        connect("nils", 0);
        when(userRepository.findByUsername("nils")).thenThrow(new RuntimeException("mongo down"));

        assertDoesNotThrow(() -> handler.sweepRevokedSessions());
    }
}
