package nrck.rustplusBackend.service;

import nrck.rustplusBackend.model.SessionsRevokedEvent;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.UserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.context.ApplicationEventPublisher;

import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;

/**
 * Revocation as seen by a connection that authenticated once and then stayed
 * open. HTTP re-checks the account on every request; a websocket cannot, so it
 * asks these two questions instead — and has to be TOLD when the answer changes.
 */
class SessionServiceTest {

    private UserRepository userRepository;
    private ApplicationEventPublisher eventPublisher;
    private SessionService service;

    @BeforeEach
    void setUp() {
        userRepository = mock(UserRepository.class);
        eventPublisher = mock(ApplicationEventPublisher.class);
        service = new SessionService(userRepository, eventPublisher);
    }

    private User user(String username) {
        User user = new User();
        user.setId("id-" + username);
        user.setUsername(username);
        when(userRepository.findByUsername(username)).thenReturn(Optional.of(user));
        return user;
    }

    @Test
    void aSessionIsCurrentOnlyAtTheAccountsLiveTokenVersion() {
        user("nils").setTokenVersion(3);

        assertTrue(service.isSessionCurrent("nils", 3));
        assertFalse(service.isSessionCurrent("nils", 2), "token minted before the revoke");
        assertFalse(service.isSessionCurrent("nils", null), "no snapshot = cannot be proven current");
        assertFalse(service.isSessionCurrent(null, 3));
        assertFalse(service.isSessionCurrent("ghost", 0), "account deleted out from under the socket");
    }

    /** null tokenVersion on a document that predates the field means 0, not "any". */
    @Test
    void unversionedAccountIsCurrentAtZero() {
        user("legacy");

        assertTrue(service.isSessionCurrent("legacy", 0));
        assertFalse(service.isSessionCurrent("legacy", 1));
    }

    @Test
    void disabledAccountHasNoLiveVersionAtAll() {
        User banned = user("banned");
        banned.setTokenVersion(7);
        banned.setEnabled(false);

        assertEquals(Optional.empty(), service.liveTokenVersion("banned"));
        assertFalse(service.isSessionCurrent("banned", 7), "matching version, but the account is banned");
    }

    @Test
    void revokeBumpsTheVersionAndAnnouncesItToTheSocketLayer() {
        User user = user("nils");

        assertEquals(200, service.revokeSessions("nils").getStatusCode().value());

        assertEquals(1, user.tokenVersionOrZero());
        verify(userRepository).save(user);
        verify(eventPublisher).publishEvent(any(SessionsRevokedEvent.class));
        assertFalse(service.isSessionCurrent("nils", 0), "the socket's snapshot is now stale");
    }

    @Test
    void disablingRevokesAndAnnounces() {
        User user = user("nils");

        service.setEnabled("nils", false);

        assertFalse(user.isEnabled());
        assertEquals(1, user.tokenVersionOrZero());
        verify(eventPublisher).publishEvent(any(SessionsRevokedEvent.class));
    }

    /** Re-enabling is not a revocation: it must not kick the account's own sockets. */
    @Test
    void enablingAnnouncesNothing() {
        User user = user("nils");
        user.setEnabled(false);

        service.setEnabled("nils", true);

        assertTrue(user.isEnabled());
        assertEquals(0, user.tokenVersionOrZero());
        verifyNoInteractions(eventPublisher);
    }

    @Test
    void unknownUserIs404AndAnnouncesNothing() {
        when(userRepository.findByUsername("ghost")).thenReturn(Optional.empty());

        assertEquals(404, service.revokeSessions("ghost").getStatusCode().value());
        assertEquals(404, service.setEnabled("ghost", false).getStatusCode().value());
        verifyNoInteractions(eventPublisher);
    }
}
