package nrck.rustplusBackend.service;

import nrck.rustplusBackend.model.PairToken;
import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.PairTokenRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Service;

import java.security.SecureRandom;
import java.util.Date;
import java.util.stream.Stream;

@Service
public class DiscordService {

    private static final org.slf4j.Logger log = org.slf4j.LoggerFactory.getLogger(DiscordService.class);

    private final UserRepository userRepository;
    private final BotRepository botRepository;
    private final PairTokenRepository pairTokenRepository;

    // Pairing tokens are short (typed into Discord), live ~10 min, one-time. No ambiguous
    // characters (0/O, 1/I) so they're easy to read off the dashboard.
    private static final SecureRandom RANDOM = new SecureRandom();
    private static final String ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    private static final int TOKEN_LEN = 8;
    private static final long TOKEN_TTL_MS = 10 * 60 * 1000;

    private final org.springframework.data.mongodb.core.MongoTemplate mongoTemplate;
    private final RustPlusService rustPlusService;

    public DiscordService(UserRepository userRepository, BotRepository botRepository,
                          PairTokenRepository pairTokenRepository,
                          org.springframework.data.mongodb.core.MongoTemplate mongoTemplate,
                          RustPlusService rustPlusService) {
        this.userRepository = userRepository;
        this.botRepository = botRepository;
        this.pairTokenRepository = pairTokenRepository;
        this.mongoTemplate = mongoTemplate;
        this.rustPlusService = rustPlusService;
    }

    private String randomToken() {
        StringBuilder sb = new StringBuilder(TOKEN_LEN);
        for (int i = 0; i < TOKEN_LEN; i++) {
            sb.append(ALPHABET.charAt(RANDOM.nextInt(ALPHABET.length())));
        }
        return sb.toString();
    }

    // Issue a one-time pairing token for the authenticated user.
    public ResponseEntity<String> issuePairToken(String userId) {
        if (userId == null) return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
        String token = null;
        for (int attempt = 0; attempt < 5; attempt++) { // retry the rare unique collision
            String candidate = randomToken();
            if (pairTokenRepository.findByToken(candidate).isEmpty()) {
                token = candidate;
                break;
            }
        }
        if (token == null) return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR).build();
        PairToken pt = new PairToken();
        pt.setToken(token);
        pt.setUserId(userId);
        pt.setExpiresAt(new Date(System.currentTimeMillis() + TOKEN_TTL_MS));
        pairTokenRepository.save(pt);
        return ResponseEntity.ok(token);
    }

    // Consume a pairing token: link the Discord id to the token's user, then delete the
    // token so it can't be replayed. Expired/unknown tokens are rejected.
    public ResponseEntity<String> pairWithToken(String token, String discordId) {
        if (token == null || token.isBlank()) return ResponseEntity.badRequest().body("missing token");
        return pairTokenRepository.findByToken(token.trim().toUpperCase()).map(pt -> {
            if (pt.getExpiresAt() == null || pt.getExpiresAt().before(new Date())) {
                pairTokenRepository.delete(pt);
                return ResponseEntity.status(HttpStatus.GONE).body("token expired");
            }
            return userRepository.findById(pt.getUserId()).map(user -> {
                // Take the id off whoever held it first. `discordId` is indexed
                // but deliberately NOT unique, and the only reader is an
                // Optional-returning derived finder — which throws
                // IncorrectResultSizeDataAccessException the moment two documents
                // match. Someone with two platform accounts pairing the same
                // Discord to both (two invite codes during a beta is ordinary)
                // therefore broke every Discord command they had, permanently,
                // with a 500 that points at the database rather than at pairing.
                userRepository.findByDiscordId(discordId).ifPresent(previous -> {
                    if (previous.getId().equals(user.getId())) return;
                    log.info("discord id moved from {} to {}", previous.getUsername(), user.getUsername());
                    mongoTemplate.updateFirst(
                            org.springframework.data.mongodb.core.query.Query.query(
                                    org.springframework.data.mongodb.core.query.Criteria.where("_id").is(previous.getId())),
                            new org.springframework.data.mongodb.core.query.Update().unset("discordId"),
                            nrck.rustplusBackend.model.User.class);
                });
                user.setDiscordId(discordId);
                // One field. A whole-document save from a copy read moments ago
                // can write back an enabled flag or tokenVersion an admin changed
                // in between, undoing a ban or a session revocation silently.
                mongoTemplate.updateFirst(
                        org.springframework.data.mongodb.core.query.Query.query(
                                org.springframework.data.mongodb.core.query.Criteria.where("_id").is(user.getId())),
                        new org.springframework.data.mongodb.core.query.Update().set("discordId", discordId),
                        nrck.rustplusBackend.model.User.class);
                pairTokenRepository.delete(pt); // one-time: consume it
                refreshAuthStateAfterLinkChange(user);
                return ResponseEntity.ok(user.getUsername());
            }).orElseGet(() -> {
                pairTokenRepository.delete(pt);
                return ResponseEntity.status(HttpStatus.NOT_FOUND).body("user not found");
            });
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).body("invalid token"));
    }

    /**
     * A Discord link changed hands, which changes who the GRANT commands
     * (!trust, !auth from Discord) recognise: the user's own running bots need
     * the fresh ownerDiscordId, and any owner who made this user an OFFICER
     * needs their officerDiscordIds recomputed. Running bots only; stopped
     * ones pick it up from their next /bots/start payload.
     */
    private void refreshAuthStateAfterLinkChange(nrck.rustplusBackend.model.User user) {
        rustPlusService.pushAuthStateForOwner(user.getId());
        if (user.getSteamId() != null && !user.getSteamId().isBlank()) {
            userRepository.findByOfficerSteamIdsContaining(user.getSteamId())
                    .forEach(owner -> rustPlusService.pushAuthStateForOwner(owner.getId()));
        }
    }

    //TODO: this fine for now but could expend to name and ip search at once
    public ResponseEntity<String> getBotIdByName(String serverName, String discordId) {
        return userRepository.findByDiscordId(discordId).map(user -> {
            String botId = Stream.concat(
                            botRepository.findByOwnerId(user.getId()).stream(),
                            botRepository.findByAllowedUsersContaining(user.getId()).stream())
                    .filter(bot -> serverName.equals(bot.getName()))
                    .map(RustPlusBot::getId)
                    .findFirst()
                    .orElse(null);
            return ResponseEntity.ok(botId);
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build());
    }
}
