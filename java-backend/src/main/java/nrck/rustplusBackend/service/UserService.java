package nrck.rustplusBackend.service;

import nrck.rustplusBackend.AuthUtils;
import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.UsrDetails;
import nrck.rustplusBackend.model.FCMCredentials;
import nrck.rustplusBackend.model.RustPlusCredentials;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.RustPlusCredentialsRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.bson.types.ObjectId;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestTemplate;

import java.util.List;
import java.util.Optional;

@Service
public class UserService {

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
        if (AuthUtils.hasAuth(authentication, "generateRegistrationToken")) {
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
            return registerTokenService.validateToken(token) + "";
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
            userRepository.save(user);
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build());
    }

    public ResponseEntity<String> startFCMListener(Authentication authentication) {
        UsrDetails usrDetails = (UsrDetails) authentication.getPrincipal();

        return userRepository.findById(usrDetails.usrId()).map(user -> {
            return rustPlusCredentialsRepository.findById(user.getCredId()).map(credentials -> {
                FCMCredentials fcm = new FCMCredentials(credentials, user.getId());
                String res = restTemplate.postForObject(botConfig.REST_URL() + "/user" + "/fcmListen", fcm, String.class);
                if (res.contains("on")) {
                    cacheService.addFcmUser(user.getId());
                } else if (res.contains("off")) {
                    cacheService.removeFcmUser(user.getId());
                }
                return ResponseEntity.ok(res);
            }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build());
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build());
    }

    public void startFCMListener(String userId) {
        userRepository.findById(userId).ifPresent(user -> {
            rustPlusCredentialsRepository.findById(user.getCredId()).ifPresent(credentials -> {
                FCMCredentials fcm = new FCMCredentials(credentials, userId);
                String res = restTemplate.postForObject(botConfig.REST_URL() + "/user" + "/fcmListen", fcm, String.class);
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

    public List<String> getFCMUser() {
        return cacheService.getRunningFcmUsers();
    }
}
