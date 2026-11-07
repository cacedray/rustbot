package nrck.rustplusBackend.service;

import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.UsrDetails;
import nrck.rustplusBackend.model.RustPlusCredentials;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.RustPlusCredentialsRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.Authentication;
import org.springframework.web.client.RestClientException;

import java.util.List;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/**
 * Regression coverage for the 2026-07-30 incident and for the overcorrection
 * that followed it.
 *
 * <p>The incident: dev's Mongo holds a COPY of prod's real user docs, where
 * {@code fcmListening} is already persisted {@code true}.
 * {@code app.fcm-listen-by-default=false} was only consulted for a never-set
 * flag ({@link User#wantsFcmListener}), so booting node-bot on dev re-armed four
 * real listeners and knocked prod's off the same push registration.
 *
 * <p>The overcorrection: the fix then gated the settings toggle as well, so dev
 * answered 403 to a user explicitly asking for a listener.
 *
 * <p>These tests pin BOTH halves of the line between them. The flag stops this
 * stack starting listeners on its own initiative — the restore pass, and the
 * implicit starts on credential upload/link. It does not stop a person pressing
 * the toggle.
 */
class UserServiceTest {

    private static final BackendConfig.BotConfig BOT_CONFIG =
            new BackendConfig.BotConfig("http://node-bot", "ws://node-bot/ws", "key");

    private UserRepository userRepository;
    private RustPlusCredentialsRepository credentialsRepository;
    private org.springframework.web.client.RestTemplate restTemplate;
    private CacheService cacheService;
    private RestoreExecutor restoreExecutor;
    private org.springframework.data.mongodb.core.MongoTemplate mongoTemplate;

    private UserService serviceWithDefault(boolean fcmListenByDefault) {
        userRepository = mock(UserRepository.class);
        credentialsRepository = mock(RustPlusCredentialsRepository.class);
        restTemplate = mock(org.springframework.web.client.RestTemplate.class);
        cacheService = mock(CacheService.class);
        restoreExecutor = mock(RestoreExecutor.class);
        mongoTemplate = mock(org.springframework.data.mongodb.core.MongoTemplate.class);
        return new UserService(BOT_CONFIG, restTemplate,
                userRepository, credentialsRepository, cacheService, restoreExecutor,
                mongoTemplate, fcmListenByDefault, mock(RustPlusTokens.class));
    }

    private static Authentication caller(String userId) {
        UsrDetails details = new UsrDetails(userId, "someone", "pw", List.of(), 0, true, "someone");
        return new UsernamePasswordAuthenticationToken(details, null, details.getAuthorities());
    }

    private static RustPlusCredentials credentials() {
        RustPlusCredentials creds = new RustPlusCredentials();
        RustPlusCredentials.FcmCredentials fcm = new RustPlusCredentials.FcmCredentials();
        RustPlusCredentials.FcmCredentials.Gcm gcm = new RustPlusCredentials.FcmCredentials.Gcm();
        gcm.setAndroidId("android-1");
        gcm.setSecurityToken("token-1");
        fcm.setGcm(gcm);
        creds.setFcm_credentials(fcm);
        return creds;
    }

    // ---- restoreFCMListeners: the path that actually fired -----------------

    @Test
    void restoreFCMListeners_doesNothing_whenDisabled_evenForUsersAlreadyMarkedListening() {
        UserService service = serviceWithDefault(false);
        User copiedFromProd = new User();
        copiedFromProd.setId("u1");
        copiedFromProd.setCredId("c1");
        copiedFromProd.setFcmListening(true); // exactly the copied-prod-data shape that caused the incident
        when(userRepository.findAll()).thenReturn(List.of(copiedFromProd));

        service.restoreFCMListeners();

        verifyNoInteractions(restTemplate);
        verifyNoInteractions(restoreExecutor);
        verifyNoInteractions(cacheService);
    }

    @Test
    void restoreFCMListeners_stillRestores_whenEnabled() {
        UserService service = serviceWithDefault(true);
        User user = new User();
        user.setId("u1");
        user.setCredId("c1");
        user.setFcmListening(true);
        when(userRepository.findAll()).thenReturn(List.of(user));
        when(credentialsRepository.findById("c1")).thenReturn(Optional.of(credentials()));

        service.restoreFCMListeners();

        verify(restoreExecutor).runAll(eq("FCM listener"), argThat(tasks -> tasks.size() == 1), eq(250L));
    }

    // ---- uploadCredentials: the legacy config.json upload -------------------

    /**
     * The endpoint saved whatever JSON arrived, repointed {@code credId} at it,
     * set {@code fcmListening=true}, DELETED the previous (working) credentials
     * document, and only then built an {@code FCMCredentials} — which walks four
     * dereferences deep and threw NPE. So an empty or truncated upload left the
     * account with its real credentials gone, the UI still saying linked, the
     * settings toggle 500ing forever, and no way back.
     */
    @Test
    void uploadCredentials_rejectsAMalformedBlobWithoutTouchingAnything() {
        UserService service = serviceWithDefault(true);

        ResponseEntity<String> response =
                service.uploadCredentials(caller("u1"), new RustPlusCredentials());

        assertEquals(HttpStatus.BAD_REQUEST, response.getStatusCode());
        verifyNoInteractions(credentialsRepository);
        verifyNoInteractions(userRepository);
        verifyNoInteractions(restTemplate);
    }

    @Test
    void uploadCredentials_rejectsGcmWithoutASecurityToken() {
        UserService service = serviceWithDefault(true);
        RustPlusCredentials half = credentials();
        half.getFcm_credentials().getGcm().setSecurityToken("  ");

        assertEquals(HttpStatus.BAD_REQUEST,
                service.uploadCredentials(caller("u1"), half).getStatusCode());
        verifyNoInteractions(credentialsRepository);
    }

    @Test
    void uploadCredentials_stillAcceptsARealFile() {
        UserService service = serviceWithDefault(false); // no node hand-off to stub
        User user = new User();
        user.setId("u1");
        user.setCredId("old-cred");
        when(userRepository.findById("u1")).thenReturn(Optional.of(user));

        ResponseEntity<String> response = service.uploadCredentials(caller("u1"), credentials());

        assertEquals(HttpStatus.OK, response.getStatusCode());
        assertEquals(Boolean.TRUE, user.getFcmListening());
        assertNotEquals("old-cred", user.getCredId());
        verify(credentialsRepository).deleteById("old-cred");
    }

    /** A document written before the validation existed must not be a permanent 500. */
    @Test
    void startFCMListener_saysWhatIsWrong_whenTheStoredDocumentIsIncomplete() {
        UserService service = serviceWithDefault(true);
        User user = new User();
        user.setId("u1");
        user.setCredId("c1");
        when(userRepository.findById("u1")).thenReturn(Optional.of(user));
        when(credentialsRepository.findById("c1")).thenReturn(Optional.of(new RustPlusCredentials()));

        ResponseEntity<String> response = service.startFCMListener(caller("u1"));

        assertEquals(HttpStatus.BAD_REQUEST, response.getStatusCode());
        verifyNoInteractions(restTemplate);
    }

    /** One bad document must not throw out of a loop over every user. */
    @Test
    void restoreFCMListeners_skipsAnIncompleteDocumentInsteadOfThrowing() {
        UserService service = serviceWithDefault(true);
        User broken = new User();
        broken.setId("u1");
        broken.setCredId("c1");
        broken.setFcmListening(true);
        User fine = new User();
        fine.setId("u2");
        fine.setCredId("c2");
        fine.setFcmListening(true);
        when(userRepository.findAll()).thenReturn(List.of(broken, fine));
        when(credentialsRepository.findById("c1")).thenReturn(Optional.of(new RustPlusCredentials()));
        when(credentialsRepository.findById("c2")).thenReturn(Optional.of(credentials()));

        service.restoreFCMListeners();

        verify(restoreExecutor).runAll(eq("FCM listener"), argThat(tasks -> tasks.size() == 1), eq(250L));
    }

    // ---- startFCMListener: the manual dashboard toggle ----------------------

    /**
     * The toggle is a HUMAN asking for a listener, which is the entire point of
     * a stack that may not start them by itself. It briefly answered 403 here,
     * which made the switch unusable on dev — the flag is "do not connect on
     * your own", not "FCM is off".
     */
    @Test
    void startFCMListener_turnsOn_evenWhenAutoStartIsDisabled() {
        UserService service = serviceWithDefault(false);
        User user = new User();
        user.setId("u1");
        user.setCredId("c1");
        when(userRepository.findById("u1")).thenReturn(Optional.of(user));
        when(credentialsRepository.findById("c1")).thenReturn(Optional.of(credentials()));
        // Node unreachable -> currentlyListening falls back to persisted intent
        // (unset, default false) -> not listening -> turnOn = true.
        when(restTemplate.getForObject(contains("getFCMState"), eq(String.class)))
                .thenThrow(new RestClientException("unreachable"));
        when(restTemplate.postForObject(contains("fcmListen"), any(), eq(String.class))).thenReturn("on");

        ResponseEntity<String> res = service.startFCMListener(caller("u1"));

        assertEquals(HttpStatus.OK, res.getStatusCode());
        verify(restTemplate).postForObject(contains("fcmListen"), any(), eq(String.class));
        verify(cacheService).addFcmUser("u1");
        assertEquals(Boolean.TRUE, user.getFcmListening());
    }

    /** Turning OFF was never gated, and must stay ungated on either stack. */
    @Test
    void startFCMListener_turnsOff_whenAlreadyListening() {
        UserService service = serviceWithDefault(false);
        User user = new User();
        user.setId("u1");
        user.setCredId("c1");
        user.setFcmListening(true);
        when(userRepository.findById("u1")).thenReturn(Optional.of(user));
        when(credentialsRepository.findById("c1")).thenReturn(Optional.of(credentials()));
        when(restTemplate.getForObject(contains("getFCMState"), eq(String.class))).thenReturn("on");
        when(restTemplate.postForObject(contains("fcmListen"), any(), eq(String.class))).thenReturn("off");

        ResponseEntity<String> res = service.startFCMListener(caller("u1"));

        assertEquals(HttpStatus.OK, res.getStatusCode());
        verify(cacheService).removeFcmUser("u1");
        assertEquals(Boolean.FALSE, user.getFcmListening());
    }

    /**
     * The two must not undo each other: a manual opt-in on a no-auto-start stack
     * persists, but the restore pass still refuses to act on it. The consequence
     * is by design — press the toggle again after a restart.
     */
    @Test
    void manualOptIn_isStillNotAutoRestored_whenAutoStartIsDisabled() {
        UserService service = serviceWithDefault(false);
        User user = new User();
        user.setId("u1");
        user.setCredId("c1");
        user.setFcmListening(true); // as left by the manual toggle above
        when(userRepository.findAll()).thenReturn(List.of(user));

        service.restoreFCMListeners();

        verifyNoInteractions(restTemplate);
        verifyNoInteractions(restoreExecutor);
    }

    @Test
    void startFCMListener_stillWorks_whenEnabled() {
        UserService service = serviceWithDefault(true);
        User user = new User();
        user.setId("u1");
        user.setCredId("c1");
        user.setFcmListening(false); // explicit "off", so turnOn = true regardless of the stack default
        when(userRepository.findById("u1")).thenReturn(Optional.of(user));
        when(credentialsRepository.findById("c1")).thenReturn(Optional.of(credentials()));
        when(restTemplate.getForObject(contains("getFCMState"), eq(String.class)))
                .thenThrow(new RestClientException("unreachable"));
        when(restTemplate.postForObject(contains("fcmListen"), any(), eq(String.class))).thenReturn("on");

        ResponseEntity<String> res = service.startFCMListener(caller("u1"));

        assertEquals(HttpStatus.OK, res.getStatusCode());
        verify(restTemplate).postForObject(contains("fcmListen"), any(), eq(String.class));
        verify(cacheService).addFcmUser("u1");
    }

    // ---- linkRustPlus / uploadCredentials: the credential-(re)link paths ----

    @Test
    void linkRustPlus_persistsIntentButDoesNotStartListener_whenDisabled() {
        UserService service = serviceWithDefault(false);
        User user = new User();
        user.setId("u1");
        user.setSteamId("76561198000000001");      // a link must be of the account you sign in with
        when(userRepository.findById("u1")).thenReturn(Optional.of(user));
        RustPlusCredentials linked = credentials();
        linked.setRustplus_auth_token(RustPlusAuthTokenTest.token("76561198000000001", 1, 2));
        when(restTemplate.postForObject(contains("fcmRegister"), any(), eq(RustPlusCredentials.class)))
                .thenReturn(linked);

        ResponseEntity<String> res = service.linkRustPlus(caller("u1"),
                RustPlusAuthTokenTest.token("76561198000000001", 1, 2));

        assertEquals(HttpStatus.OK, res.getStatusCode());
        assertEquals(Boolean.FALSE, user.getFcmListening());
        verify(restTemplate, never()).postForObject(contains("/user/fcmListen"), any(), eq(String.class));
    }

    @Test
    void uploadCredentials_persistsIntentButDoesNotStartListener_whenDisabled() {
        UserService service = serviceWithDefault(false);
        User user = new User();
        user.setId("u1");
        when(userRepository.findById("u1")).thenReturn(Optional.of(user));

        ResponseEntity<String> res = service.uploadCredentials(caller("u1"), credentials());

        assertEquals(HttpStatus.OK, res.getStatusCode());
        assertEquals(Boolean.TRUE, user.getFcmListening());
        verify(restTemplate, never()).postForObject(contains("/user/fcmListen"), any(), eq(String.class));
    }
}
