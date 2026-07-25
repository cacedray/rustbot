package nrck.rustplusBackend.service;

import nrck.rustplusBackend.AuthUtils;
import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.UsrDetails;
import nrck.rustplusBackend.model.FCMCredentials;
import nrck.rustplusBackend.model.RustPlusCredentials;
import nrck.rustplusBackend.model.RustPlusLinkRequest;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.RustPlusCredentialsRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.bson.types.ObjectId;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestClientException;
import org.springframework.web.client.RestTemplate;

import java.util.List;
import java.util.Optional;

@Service
public class UserService {

    private static final Logger log = LoggerFactory.getLogger(UserService.class);

    private final BackendConfig.BotConfig botConfig;
    private final RestTemplate restTemplate;
    private final RegisterTokenService registerTokenService;
    private final UserRepository userRepository;
    private final RustPlusCredentialsRepository rustPlusCredentialsRepository;
    private final CacheService cacheService;

    public UserService(BackendConfig.BotConfig botConfig, RestTemplate restTemplate, RegisterTokenService registerTokenService, UserRepository userRepository, RustPlusCredentialsRepository rustPlusCredentialsRepository, CacheService cacheService) {
        this.botConfig = botConfig;
        this.restTemplate = restTemplate;
        this.registerTokenService = registerTokenService;
        this.userRepository = userRepository;
        this.rustPlusCredentialsRepository = rustPlusCredentialsRepository;
        this.cacheService = cacheService;
    }

    public String generateRegistrationToken(Authentication authentication) {
        if (AuthUtils.hasAuthOrAdmin(authentication, "generateRegistrationToken")) {
            try {
                return registerTokenService.generateToken();
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
        }
        return "Forbidden";
    }

    public String addAuthorities(Authentication authentication, String authority) {
        if (AuthUtils.hasAuth(authentication, "addAuthorities")) {
            UserDetails userDetails = (UserDetails) authentication.getPrincipal();
            Optional<User> userOpt = userRepository.findByUsername(userDetails.getUsername());
            if (userOpt.isPresent()) {
                User user = userOpt.get();
                user.addAuthority(authority);
                userRepository.save(user);
                return "Authority added";
            }
            return "Failed to find User";
        }
        return "Forbidden";
    }

    public String testToken(String token) {
        try {
            // Read-only check: testing a code must not spend it.
            return registerTokenService.isValid(token) + "";
        } catch (Exception e)  {
            throw new RuntimeException(e);
        }
    }

    public ResponseEntity<String> uploadCredentials(Authentication authentication, RustPlusCredentials credentials) {
        UsrDetails usrDetails = (UsrDetails) authentication.getPrincipal();
        String credId = new ObjectId().toString();
        credentials.setId(credId);
        rustPlusCredentialsRepository.save(credentials);
        return userRepository.findById(usrDetails.usrId()).map(user -> {
            user.setCredId(credId);
            // Fresh credentials imply the user wants alerts: listener is always-on
            // unless they explicitly turn it off later.
            user.setFcmListening(true);
            userRepository.save(user);
            restartFCMListenerOnNode(user.getId(), credentials);
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build());
    }

    /**
     * Self-serve replacement for the manual config.json upload: takes the Rust+ auth
     * token captured by the dashboard's Steam-login popup, has the node-bot run the
     * full fcm-register (FCM device + Expo token + Rust Companion API), stores the
     * returned credentials for this user and (re)starts their FCM listener.
     */
    public ResponseEntity<String> linkRustPlus(Authentication authentication, String authToken) {
        UsrDetails usrDetails = (UsrDetails) authentication.getPrincipal();
        if (authToken == null || authToken.isBlank()) {
            return ResponseEntity.badRequest().body("authToken required");
        }

        RustPlusCredentials credentials;
        try {
            credentials = restTemplate.postForObject(botConfig.REST_URL() + "/user" + "/fcmRegister",
                    new RustPlusLinkRequest(authToken), RustPlusCredentials.class);
        } catch (RestClientException e) {
            return ResponseEntity.status(HttpStatus.BAD_GATEWAY).body("registration with Rust+ failed");
        }
        if (credentials == null || credentials.getFcm_credentials() == null
                || credentials.getFcm_credentials().getGcm() == null) {
            return ResponseEntity.status(HttpStatus.BAD_GATEWAY).body("registration with Rust+ failed");
        }

        String credId = new ObjectId().toString();
        credentials.setId(credId);
        return userRepository.findById(usrDetails.usrId()).map(user -> {
            rustPlusCredentialsRepository.save(credentials);
            user.setCredId(credId);
            // Linking (or re-linking) means the user wants alerts: always-on unless
            // they explicitly turn the listener off later.
            user.setFcmListening(true);
            userRepository.save(user);
            restartFCMListenerOnNode(user.getId(), credentials);
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build());
    }

    /**
     * After a (re)link the node may hold a listener with STALE credentials, so push
     * an explicit "off" (tears down whatever runs for this user) followed by "on"
     * with the fresh ones. Failing here is non-fatal: linking succeeded and the
     * reconnect re-push (restoreFCMListeners) will bring the listener up later.
     */
    private void restartFCMListenerOnNode(String userId, RustPlusCredentials credentials) {
        try {
            restTemplate.postForObject(botConfig.REST_URL() + "/user" + "/fcmListen",
                    new FCMCredentials(credentials, userId, "off"), String.class);
            String res = restTemplate.postForObject(botConfig.REST_URL() + "/user" + "/fcmListen",
                    new FCMCredentials(credentials, userId, "on"), String.class);
            if (res != null && res.contains("on")) {
                cacheService.addFcmUser(userId);
            }
        } catch (RestClientException ignored) {
        }
    }

    /**
     * Settings toggle. Flips relative to the LIVE node state (that's what the UI
     * shows), pushes the explicit desired state to the node and persists it on the
     * user doc — the persisted flag is what restoreFCMListeners() re-asserts after
     * a node/backend restart.
     */
    public ResponseEntity<String> startFCMListener(Authentication authentication) {
        UsrDetails usrDetails = (UsrDetails) authentication.getPrincipal();

        return userRepository.findById(usrDetails.usrId()).map(user -> {
            if (user.getCredId() == null) return ResponseEntity.status(HttpStatus.NOT_FOUND).<String>build();
            return rustPlusCredentialsRepository.findById(user.getCredId()).map(credentials -> {
                boolean turnOn = !currentlyListening(user);
                FCMCredentials fcm = new FCMCredentials(credentials, user.getId(), turnOn ? "on" : "off");
                String res;
                try {
                    res = restTemplate.postForObject(botConfig.REST_URL() + "/user" + "/fcmListen", fcm, String.class);
                } catch (RestClientException e) {
                    return ResponseEntity.status(HttpStatus.BAD_GATEWAY).body("listener service unreachable");
                }
                user.setFcmListening(turnOn);
                userRepository.save(user);
                if (turnOn) {
                    cacheService.addFcmUser(user.getId());
                } else {
                    cacheService.removeFcmUser(user.getId());
                }
                return ResponseEntity.ok(res);
            }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build());
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build());
    }

    // Live listener state from the node when reachable (the toggle must flip what
    // the user sees), falling back to the persisted intent.
    private boolean currentlyListening(User user) {
        try {
            String live = restTemplate.getForObject(botConfig.REST_URL() + "/user" + "/getFCMState?userId=" + user.getId(), String.class);
            if (live != null) return live.contains("on");
        } catch (RestClientException ignored) {
        }
        return user.wantsFcmListener();
    }

    /**
     * Re-assert every user's persisted listener state on the node. Called on every
     * node-bot (re)connect: a node restart loses all in-memory listeners, and the
     * always-on contract says they come back without any user action. Explicit
     * "on" is idempotent — an already-running listener is left alone.
     */
    public void restoreFCMListeners() {
        userRepository.findAll().forEach(user -> {
            if (user.getCredId() == null || !user.wantsFcmListener()) return;
            rustPlusCredentialsRepository.findById(user.getCredId()).ifPresent(credentials -> {
                try {
                    restTemplate.postForObject(botConfig.REST_URL() + "/user" + "/fcmListen",
                            new FCMCredentials(credentials, user.getId(), "on"), String.class);
                    cacheService.addFcmUser(user.getId());
                } catch (RestClientException e) {
                    log.warn("FCM listener restore failed for {}: {}", user.getUsername(), e.getMessage());
                }
            });
        });
    }

    public ResponseEntity<RustPlusCredentials> getFcmCred(Authentication authentication) {
        UsrDetails usrDetails = (UsrDetails) authentication.getPrincipal();

        return userRepository.findById(usrDetails.usrId()).map(user ->
                        rustPlusCredentialsRepository.findById(user.getCredId()).map(ResponseEntity::ok)
                .orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build()))
                .orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build());
    }

    public ResponseEntity<String> getFCMListeningState(Authentication authentication) {
        UsrDetails usrDetails = (UsrDetails) authentication.getPrincipal();

        String res = restTemplate.getForObject(botConfig.REST_URL() + "/user" + "/getFCMState?userId=" + usrDetails.getId(), String.class);
        return ResponseEntity.ok(res);
    }

}
