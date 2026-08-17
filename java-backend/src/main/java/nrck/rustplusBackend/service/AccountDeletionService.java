package nrck.rustplusBackend.service;

import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.ReservedUsernames;
import nrck.rustplusBackend.model.FCMCredentials;
import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.RustPlusCredentialsRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestClientException;
import org.springframework.web.client.RestTemplate;

import java.util.List;

/**
 * Erasing an account, and everything hanging off it.
 *
 * <p>No such path existed — not even for an admin. A public service holding Steam
 * IDs, Discord IDs, chat transcripts of people who never signed up, and live push
 * credentials had no way to remove a user, so a churned account's Rust+ token
 * lived on indefinitely. That is a GDPR Article 17 problem as well as an
 * accumulating pile of live credentials.
 *
 * <p>Order matters throughout: every side effect that needs data happens BEFORE
 * the data is deleted, and the user document goes last, so a failure part-way
 * leaves an account that can be deleted again rather than an unreachable
 * half-deleted one. The whole thing is deliberately idempotent for that reason.
 */
@Service
public class AccountDeletionService {

    private static final Logger log = LoggerFactory.getLogger(AccountDeletionService.class);

    private final UserRepository userRepository;
    private final RustPlusCredentialsRepository credentialsRepository;
    private final RustPlusService rustPlusService;
    private final FriendService friendService;
    private final CacheService cacheService;
    private final RestTemplate restTemplate;
    private final BackendConfig.BotConfig botConfig;

    public AccountDeletionService(UserRepository userRepository,
                                  RustPlusCredentialsRepository credentialsRepository,
                                  RustPlusService rustPlusService,
                                  FriendService friendService,
                                  CacheService cacheService,
                                  RestTemplate restTemplate,
                                  BackendConfig.BotConfig botConfig) {
        this.userRepository = userRepository;
        this.credentialsRepository = credentialsRepository;
        this.rustPlusService = rustPlusService;
        this.friendService = friendService;
        this.cacheService = cacheService;
        this.restTemplate = restTemplate;
        this.botConfig = botConfig;
    }

    public ResponseEntity<String> deleteAccount(String username, String actor) {
        // The service account and the reserved operator names are infrastructure,
        // not user accounts — deleting "server" would silently break every bot in
        // the system, so it is refused even for an admin.
        if (ReservedUsernames.isReserved(username)) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN)
                    .body("That account is part of the platform and cannot be deleted.");
        }

        return userRepository.findByUsername(username).map(user -> {
            String userId = user.getId();
            log.info("account deletion for {} (id {}) requested by {}", username, userId, actor);

            stopFcmListener(user);

            // Owned bots: full teardown each — stops the runtime, drops the cache
            // entry and purges that bot's chat transcript.
            List<RustPlusBot> owned = rustPlusService.botsOwnedBy(userId);
            for (RustPlusBot bot : owned) {
                rustPlusService.purgeBot(bot.getId(), actor);
            }

            // Bots belonging to OTHER people that this user was allowed onto. Those
            // bots survive; only the grant goes. Without this the deleted user's id
            // would sit in strangers' allowedUsers lists forever.
            List<RustPlusBot> shared = rustPlusService.botsSharedWith(userId);
            for (RustPlusBot bot : shared) {
                rustPlusService.revokeSharedAccess(bot, userId);
            }

            // Friendships, requests, notifications, and this steamId on every
            // other user's standing lists — same shape as the allowedUsers
            // pull above: the other accounts survive, only the grants go.
            friendService.purgeUser(user);

            // Credentials before the user, or the credId pointer is gone and the
            // document becomes an unfindable orphan.
            if (user.getCredId() != null) {
                try {
                    credentialsRepository.deleteById(user.getCredId());
                } catch (RuntimeException e) {
                    // ABORT, do not carry on. Deleting the user next would strip
                    // the only pointer to that document, and it holds a Rust+ auth
                    // token in plain text — unfindable afterwards, so no cleanup
                    // and no future cascade can ever reach it. That is the exact
                    // orphan this ordering exists to prevent, so swallowing the
                    // failure defeated the design. Deletion is idempotent: the
                    // bots and shares already removed stay removed, and a retry
                    // finishes the job.
                    // Do NOT claim nothing was removed: the bots and the shares
                    // above are already gone by this point. Saying otherwise sent
                    // the user away believing their account was intact while four
                    // of their bots had been purged and stopped.
                    log.error("aborting deletion of {}: bots and shares are already removed, but credentials {} " +
                                    "could not be deleted: {}",
                            username, user.getCredId(), e.getMessage());
                    return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR)
                            .body("Your bots and shared access were removed, but your stored Rust+ credentials "
                                    + "could not be deleted, so the account itself is still here. Run the delete "
                                    + "again to finish it.");
                }
            }

            cacheService.removeFcmUser(userId);
            userRepository.delete(user);

            log.info("account {} deleted: {} bots removed, {} shared grants revoked",
                    username, owned.size(), shared.size());

            // One refresh at the end rather than one per bot.
            rustPlusService.notifyBotListChanged();
            return ResponseEntity.ok("account deleted");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).body("no such user"));
    }

    /**
     * Tell the node to drop this user's Firebase listener. Needs the credentials,
     * which is why it runs before they are deleted. Best-effort: an unreachable
     * node must not block an erasure request, and the listener cannot be restored
     * afterwards anyway — restoreFCMListeners iterates users, and this one is about
     * to stop existing.
     */
    private void stopFcmListener(User user) {
        if (user.getCredId() == null) return;
        credentialsRepository.findById(user.getCredId()).ifPresent(credentials -> {
            try {
                restTemplate.postForObject(botConfig.REST_URL() + "/user" + "/fcmListen",
                        new FCMCredentials(credentials, user.getId(), "off"), String.class);
            } catch (RestClientException e) {
                log.warn("could not stop FCM listener for {}: {}", user.getUsername(), e.getMessage());
            }
        });
    }
}
