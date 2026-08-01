package nrck.rustplusBackend.service;

import nrck.rustplusBackend.model.SessionsRevokedEvent;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.UserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.data.mongodb.core.FindAndModifyOptions;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;
import org.mockito.ArgumentCaptor;

import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.*;

/**
 * Revocation as seen by a connection that authenticated once and then stayed
 * open. HTTP re-checks the account on every request; a websocket cannot, so it
 * asks these two questions instead — and has to be TOLD when the answer changes.
 */
class SessionServiceTest {

    private UserRepository userRepository;
    private ApplicationEventPublisher eventPublisher;
    private MongoTemplate mongoTemplate;
    private SessionService service;
    private User lastUser;

    @BeforeEach
    void setUp() {
        userRepository = mock(UserRepository.class);
        eventPublisher = mock(ApplicationEventPublisher.class);
        mongoTemplate = mock(MongoTemplate.class);
        // Stub findAndModify for real. Leaving it unstubbed meant it returned
        // null, so every assertion below was verifying the "document is gone"
        // FALLBACK rather than the $inc -- they would have passed with the Mongo
        // write deleted outright. The stub applies the update the way the
        // database would and hands back the new document, which is what
        // returnNew(true) promises.
        when(mongoTemplate.findAndModify(any(Query.class), any(Update.class),
                any(FindAndModifyOptions.class), eq(User.class))).thenAnswer(call -> {
            Update update = call.getArgument(1);
            User stored = lastUser;
            if (stored == null) return null;
            stored.setTokenVersion(stored.tokenVersionOrZero() + 1);
            if (update.toString().contains("enabled")) stored.setEnabled(false);
            return stored;
        });
        service = new SessionService(userRepository, eventPublisher, mongoTemplate);
    }

    private User user(String username) {
        User user = new User();
        user.setId("id-" + username);
        user.setUsername(username);
        when(userRepository.findByUsername(username)).thenReturn(Optional.of(user));
        lastUser = user;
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

    /**
     * A revoke used to be a whole-document save from a copy read moments before.
     * Every other path that touches a user document did the same — and
     * startFCMListener makes two blocking node-bot calls inside its window — so
     * a request already in flight could finish afterwards and write back the old
     * `enabled` and `tokenVersion`, silently undoing a ban the admin had just
     * been told succeeded.
     */
    @Test
    void aBanIsOneTargetedWriteRatherThanAWholeDocumentSave() {
        user("nils");

        service.setEnabled("nils", false);

        ArgumentCaptor<Update> update = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate).findAndModify(any(Query.class), update.capture(),
                any(FindAndModifyOptions.class), eq(User.class));
        String written = update.getValue().toString();
        assertTrue(written.contains("$inc"), written);
        assertTrue(written.contains("tokenVersion"), written);
        assertTrue(written.contains("enabled"), written);
        verify(userRepository, never()).save(any());
    }

    @Test
    void revokingWithoutBanningLeavesTheEnabledFlagAlone() {
        user("nils");

        service.revokeSessions("nils");

        ArgumentCaptor<Update> update = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate).findAndModify(any(Query.class), update.capture(),
                any(FindAndModifyOptions.class), eq(User.class));
        assertFalse(update.getValue().toString().contains("enabled"));
    }

    @Test
    void reEnablingWritesOnlyTheEnabledFlag() {
        user("nils");

        service.setEnabled("nils", true);

        ArgumentCaptor<Update> update = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate).updateFirst(any(Query.class), update.capture(), eq(User.class));
        String written = update.getValue().toString();
        assertTrue(written.contains("enabled"), written);
        assertFalse(written.contains("tokenVersion"), written);
        verify(userRepository, never()).save(any());
    }

    /**
     * A revoke that wrote nothing used to log success, publish the revocation
     * event and answer 200, while every token it claimed to kill stayed valid.
     */
    @Test
    void aRevokeThatWritesNothingIsNotReportedAsSuccess() {
        user("nils");
        when(mongoTemplate.findAndModify(any(Query.class), any(Update.class),
                any(FindAndModifyOptions.class), eq(User.class))).thenReturn(null);

        assertThrows(IllegalStateException.class, () -> service.revokeSessions("nils"));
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
