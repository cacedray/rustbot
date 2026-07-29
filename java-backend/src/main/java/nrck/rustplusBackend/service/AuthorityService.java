package nrck.rustplusBackend.service;

import nrck.rustplusBackend.Authorities;
import nrck.rustplusBackend.AuthUtils;
import nrck.rustplusBackend.StartupBootstrap;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.observability.EventLog;
import nrck.rustplusBackend.repo.UserRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.stereotype.Service;

/**
 * Granting and revoking authorities, from the admin panel.
 *
 * <p>Replaces the deleted {@code POST /user/addAuthority}, which let anyone
 * holding one permission grant THEMSELVES any other — including {@code admin} —
 * against no allowlist and with no target parameter. The differences that make
 * this one safe are all here rather than in the route:
 *
 * <ul>
 *   <li>only the {@link Authorities#OWNER} tier may call it, and admin does not
 *       imply owner — otherwise any admin could mint more admins and the tier
 *       would mean nothing;</li>
 *   <li>the authority has to be in {@link Authorities#GRANTABLE}, so
 *       {@code owner} and {@code service} are unreachable no matter what is
 *       posted;</li>
 *   <li>owners and the service account are not valid targets, so nobody can
 *       demote the top tier or edit the node-bot's account through the UI.</li>
 * </ul>
 *
 * <p>Enforcement of the result is immediate: {@code JwtAuthFilter} re-reads the
 * account from Mongo on every request, so a revoked authority stops working on
 * the target's very next call. What lags is only the SPA's cached permission
 * list, and {@code GET /auth/permissions} exists to re-read that cheaply.
 */
@Service
public class AuthorityService {

    private static final Logger log = LoggerFactory.getLogger(AuthorityService.class);

    private final UserRepository userRepository;
    private final EventLog events;

    public AuthorityService(UserRepository userRepository, EventLog events) {
        this.userRepository = userRepository;
        this.events = events;
    }

    public ResponseEntity<String> setAuthority(Authentication actor, String targetUsername,
                                               String authority, boolean granted) {
        if (!AuthUtils.isOwner(actor)) {
            // Worth an event: this is an admin reaching for the one control the
            // admin tier deliberately does not carry, and the answer to "did
            // someone try to promote themselves" should not be a shrug.
            events.event("admin.authority.denied")
                    .with("actor", actor.getName())
                    .with("target", targetUsername)
                    .with("authority", authority)
                    .warn();
            return ResponseEntity.status(HttpStatus.FORBIDDEN)
                    .body("Only the owner can change authorities.");
        }
        if (!Authorities.isGrantable(authority)) {
            return ResponseEntity.badRequest()
                    .body("'" + authority + "' is not an authority that can be granted here.");
        }

        return userRepository.findByUsername(targetUsername).map(target -> {
            if (StartupBootstrap.SERVICE_ACCOUNT_USERNAME.equals(target.getUsername())) {
                return ResponseEntity.status(HttpStatus.FORBIDDEN)
                        .body("The service account's authorities are fixed.");
            }
            // Covers the owner editing themselves, which is the case that matters:
            // ADMIN_USERS/OWNER_USERS would re-grant it at the next restart anyway,
            // so allowing it would only produce a confusing half-demoted state.
            if (target.hasAuthority(Authorities.OWNER)) {
                return ResponseEntity.status(HttpStatus.FORBIDDEN)
                        .body("Owner accounts are set by OWNER_USERS in the deployment, not here.");
            }
            return apply(actor, target, authority, granted);
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).body("No such user."));
    }

    private ResponseEntity<String> apply(Authentication actor, User target, String authority, boolean granted) {
        // Idempotent: re-granting what someone already has is a no-op that reports
        // success, so a double-click or a stale panel can't produce an error the
        // operator has to interpret.
        if (target.hasAuthority(authority) == granted) {
            return ResponseEntity.ok(granted ? "already granted" : "already revoked");
        }
        if (granted) {
            target.addAuthority(authority);
        } else {
            target.removeAuthority(authority);
        }
        userRepository.save(target);

        // WARN, like the boot-time admin grant: a privilege change is the most
        // sensitive thing that happens here and should stand out in a tail.
        log.warn("{} {} '{}' {} {}", actor.getName(), granted ? "granted" : "revoked", authority,
                granted ? "to" : "from", target.getUsername());
        events.event(granted ? "admin.authority.granted" : "admin.authority.revoked")
                .with("actor", actor.getName())
                .with("target", target.getUsername())
                .with("authority", authority)
                .warn();
        return ResponseEntity.ok(granted ? "granted" : "revoked");
    }
}
