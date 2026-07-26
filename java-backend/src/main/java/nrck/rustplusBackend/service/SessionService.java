package nrck.rustplusBackend.service;

import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.UserRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Service;

/**
 * The actions that make a stateless JWT revocable.
 *
 * <p>Every token carries the account's {@code tokenVersion} at minting time and
 * is checked against the current one on each request, so bumping the version
 * invalidates every token already issued for that account — with no server-side
 * session store, and no waiting out the token's remaining lifetime. Before this
 * there was no way at all to take a token back: a stolen one stayed good for a
 * full day, and an abusive account could not be stopped.
 */
@Service
public class SessionService {

    private static final Logger log = LoggerFactory.getLogger(SessionService.class);

    private final UserRepository userRepository;

    public SessionService(UserRepository userRepository) {
        this.userRepository = userRepository;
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
            bump(user);
            log.info("sessions revoked for {} (token version now {})", username, user.tokenVersionOrZero());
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
                bump(user);
            } else {
                userRepository.save(user);
            }
            log.info("account {} {}", username, enabled ? "enabled" : "disabled (sessions revoked)");
            return ResponseEntity.ok(enabled ? "account enabled" : "account disabled");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).body("no such user"));
    }

    private void bump(User user) {
        user.setTokenVersion(user.tokenVersionOrZero() + 1);
        userRepository.save(user);
    }
}
