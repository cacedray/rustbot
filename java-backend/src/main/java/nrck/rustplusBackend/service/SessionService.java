package nrck.rustplusBackend.service;

import nrck.rustplusBackend.model.SessionsRevokedEvent;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.UserRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.data.mongodb.core.FindAndModifyOptions;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Service;

import java.util.Optional;

/**
 * The actions that make a stateless JWT revocable.
 *
 * <p>Every token carries the account's {@code tokenVersion} at minting time and
 * is checked against the current one on each request, so bumping the version
 * invalidates every token already issued for that account — with no server-side
 * session store, and no waiting out the token's remaining lifetime. Before this
 * there was no way at all to take a token back: a stolen one stayed good for a
 * full day, and an abusive account could not be stopped.
 *
 * <p>"On each request" is the whole mechanism, and a websocket is not a request.
 * It authenticates once, at its handshake, and then streams for as long as it
 * stays open — so a revoke that only bumps the document leaves the live socket
 * running: team positions, map markers and chat, to a token its owner has
 * already taken back. {@link #liveTokenVersion} is the read that lets the socket
 * layer re-check, and {@link SessionsRevokedEvent} is how it hears about a
 * revocation at the moment it happens rather than at the next sweep.
 */
@Service
public class SessionService {

    private static final Logger log = LoggerFactory.getLogger(SessionService.class);

    private final UserRepository userRepository;
    private final ApplicationEventPublisher eventPublisher;
    private final MongoTemplate mongoTemplate;

    public SessionService(UserRepository userRepository, ApplicationEventPublisher eventPublisher,
                          MongoTemplate mongoTemplate) {
        this.userRepository = userRepository;
        this.eventPublisher = eventPublisher;
        this.mongoTemplate = mongoTemplate;
    }

    /**
     * The token version this account is currently issuing, or empty when no token
     * for it is good any more — the account is disabled, or gone entirely.
     *
     * <p>One indexed read, for callers holding a connection that outlives the
     * credential check that opened it.
     */
    public Optional<Integer> liveTokenVersion(String username) {
        if (username == null) return Optional.empty();
        return userRepository.findByUsername(username)
                .filter(User::isEnabled)
                .map(User::tokenVersionOrZero);
    }

    /**
     * Whether a connection opened at {@code tokenVersion} still authenticates.
     * A null version means the connection predates the snapshot and cannot be
     * proven current, which is refused rather than trusted.
     */
    public boolean isSessionCurrent(String username, Integer tokenVersion) {
        return tokenVersion != null
                && liveTokenVersion(username).filter(tokenVersion::equals).isPresent();
    }

    /**
     * Invalidate every token for this account. Used by logout ("sign out
     * everywhere") and by an admin responding to a stolen token.
     *
     * <p>Note this logs the account out of ALL its devices, not just the caller's.
     * That is the intended semantic: the reason to revoke is usually that you do
     * not know where the token ended up.
     */
    public ResponseEntity<String> revokeSessions(String username) {
        return userRepository.findByUsername(username).map(user -> {
            bump(user, true);
            log.info("sessions revoked for {} (token version now {})", username, user.tokenVersionOrZero());
            eventPublisher.publishEvent(new SessionsRevokedEvent(this, username, "sessions revoked"));
            return ResponseEntity.ok("sessions revoked");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).body("no such user"));
    }

    /**
     * Enable or disable an account. Disabling also revokes: leaving existing
     * tokens working until they expired would make a ban take up to 24h to bite.
     */
    public ResponseEntity<String> setEnabled(String username, boolean enabled) {
        return userRepository.findByUsername(username).map(user -> {
            user.setEnabled(enabled);
            if (!enabled) {
                // One document write, both fields, no read-modify-save. Every
                // other path that touches a user document saved the WHOLE thing
                // from a copy that could be seconds old — startFCMListener makes
                // two blocking node-bot calls inside its window — so a ban could
                // be reverted by an in-flight request finishing after it, writing
                // back enabled=true and the old tokenVersion. The admin saw
                // "account disabled" and the account was not.
                bump(user, false);
                eventPublisher.publishEvent(new SessionsRevokedEvent(this, username, "account disabled"));
            } else {
                setUserField(user, "enabled", true);
            }
            log.info("account {} {}", username, enabled ? "enabled" : "disabled (sessions revoked)");
            return ResponseEntity.ok(enabled ? "account enabled" : "account disabled");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).body("no such user"));
    }

    /**
     * {@code $inc} the token version, and optionally {@code $set enabled} in the
     * same write. Uses findAndModify so the value logged and carried in the event
     * is the one the database actually landed on, not a guess from a stale read —
     * two concurrent revokes must not both report the same number.
     */
    private void bump(User user, boolean keepEnabled) {
        Update update = new Update().inc("tokenVersion", 1);
        if (!keepEnabled) update.set("enabled", false);
        User updated = mongoTemplate.findAndModify(
                Query.query(Criteria.where("_id").is(user.getId())),
                update,
                FindAndModifyOptions.options().returnNew(true),
                User.class);
        if (updated == null) {
            // The document is gone, or the write did not land. Faking the
            // increment on the in-memory copy made revokeSessions log success,
            // publish the revocation event and answer 200 with NOTHING written:
            // the tokens it claimed to kill stayed valid.
            log.warn("token-version bump for {} wrote nothing (document missing?)", user.getUsername());
            throw new IllegalStateException("could not revoke sessions for " + user.getUsername());
        }
        user.setTokenVersion(updated.tokenVersionOrZero());
    }

    private void setUserField(User user, String field, Object value) {
        mongoTemplate.updateFirst(
                Query.query(Criteria.where("_id").is(user.getId())),
                new Update().set(field, value),
                User.class);
    }
}
