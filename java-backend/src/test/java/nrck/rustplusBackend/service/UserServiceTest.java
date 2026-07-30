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
 * Regression coverage for the 2026-07-30 incident: dev's Mongo holds a COPY of
 * prod's real user docs, where {@code fcmListening} is already persisted
 * {@code true}. {@code app.fcm-listen-by-default=false} is meant to be a
 * stack-wide kill switch, but every path that can open a live FCM connection
 * used to only consult it for a never-set flag ({@link User#wantsFcmListener})
 * — so booting node-bot on dev re-armed four real listeners and knocked prod's
 * off the same push registration. These tests pin the fix: false means none of
 * these paths may open a connection, full stop, regardless of any persisted
 * per-user preference.
 */
class UserServiceTest {

    private static final BackendConfig.BotConfig BOT_CONFIG =
            new BackendConfig.BotConfig("http://node-bot", "ws://node-bot/ws", "key");

    private UserRepository userRepository;
    private RustPlusCredentialsRepository credentialsRepository;
    private org.springframework.web.client.RestTemplate restTemplate;
    private CacheService cacheService;
    private RestoreExecutor restoreExecutor;

    private UserService serviceWithDefault(boolean fcmListenByDefault) {
        userRepository = mock(UserRepository.class);
        credentialsRepository = mock(RustPlusCredentialsRepository.class);
        restTemplate = mock(org.springframework.web.client.RestTemplate.class);
        cacheService = mock(CacheService.class);
        restoreExecutor = mock(RestoreExecutor.class);
        return new UserService(BOT_CONFIG, restTemplate, mock(RegisterTokenService.class),
                userRepository, credentialsRepository, cacheService, restoreExecutor, fcmListenByDefault);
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

    // ---- startFCMListener: the manual dashboard toggle ----------------------

    @Test
    void startFCMListener_refusesToTurnOn_whenDisabled() {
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

        ResponseEntity<String> res = service.startFCMListener(caller("u1"));

        assertEquals(HttpStatus.FORBIDDEN, res.getStatusCode());
        verify(restTemplate, never()).postForObject(contains("fcmListen"), any(), eq(String.class));
        verify(userRepository, never()).save(any());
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
        when(userRepository.findById("u1")).thenReturn(Optional.of(user));
        when(restTemplate.postForObject(contains("fcmRegister"), any(), eq(RustPlusCredentials.class)))
                .thenReturn(credentials());

        ResponseEntity<String> res = service.linkRustPlus(caller("u1"), "auth-token");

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
