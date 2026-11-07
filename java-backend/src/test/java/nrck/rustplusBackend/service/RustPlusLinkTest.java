package nrck.rustplusBackend.service;

import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.UsrDetails;
import nrck.rustplusBackend.model.RustPlusCredentials;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.RustPlusCredentialsRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.http.HttpStatus;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.Authentication;
import org.springframework.web.client.RestTemplate;

import java.util.List;
import java.util.Map;
import java.util.Optional;

import static nrck.rustplusBackend.service.RustPlusAuthTokenTest.token;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/**
 * The link flow's relay-era additions: node-bot's blob now carries
 * {@code device_id}, the stored token goes to node-bot right after a link, and
 * {@code GET /user/rustplusLink} reports the token's health without the token.
 */
class RustPlusLinkTest {

    static final String STEAM = "76561198000000001";

    private UserRepository userRepository;
    private RustPlusCredentialsRepository credentialsRepository;
    private RestTemplate restTemplate;
    private RustPlusTokens tokens;
    private UserService service;
    private long clock = 1_789_000_000_000L;

    @BeforeEach
    void setUp() {
        userRepository = mock(UserRepository.class);
        credentialsRepository = mock(RustPlusCredentialsRepository.class);
        restTemplate = mock(RestTemplate.class);
        tokens = mock(RustPlusTokens.class);
        service = new UserService(new BackendConfig.BotConfig("http://node", "ws://node/ws", "key"),
                restTemplate, userRepository, credentialsRepository, mock(CacheService.class),
                mock(RestoreExecutor.class), mock(MongoTemplate.class), false, tokens) {
            @Override long now() { return clock; }
        };
        user = new User();
        user.setId("u1");
        user.setUsername("someone");
        user.setSteamId(STEAM);                     // OpenID-verified Steam login
        when(userRepository.findById("u1")).thenReturn(Optional.of(user));
    }

    private User user;

    private static Authentication caller() {
        UsrDetails details = new UsrDetails("u1", "someone", "pw", List.of(), 0, true, "someone");
        return new UsernamePasswordAuthenticationToken(details, null, details.getAuthorities());
    }

    private static RustPlusCredentials blob(String authToken, String deviceId) {
        RustPlusCredentials creds = new RustPlusCredentials();
        RustPlusCredentials.FcmCredentials fcm = new RustPlusCredentials.FcmCredentials();
        RustPlusCredentials.FcmCredentials.Gcm gcm = new RustPlusCredentials.FcmCredentials.Gcm();
        gcm.setAndroidId("android-1");
        gcm.setSecurityToken("sec-1");
        fcm.setGcm(gcm);
        creds.setFcm_credentials(fcm);
        creds.setRustplus_auth_token(authToken);
        creds.setExpo_push_token("ExponentPushToken[x]");
        creds.setDevice_id(deviceId);
        return creds;
    }

    /** What the browser extension captured: a token for the caller's own Steam account. */
    private static String captured() {
        return token(STEAM, 1_788_900_000L, 1_790_109_600L);
    }

    private void nodeRegisters(String token) {
        when(restTemplate.postForObject(eq("http://node/user/fcmRegister"), any(),
                eq(RustPlusCredentials.class))).thenAnswer(i -> blob(token, "rustplus-mono-dev"));
    }

    /** Not gated on fcm-listen-by-default (false here): no listener, just the token. */
    @Test
    void aLinkStoresTheDeviceIdAndHandsTheTokenToNode() {
        String fresh = token(STEAM, 1_789_000_000L, 1_790_209_600L);
        nodeRegisters(fresh);

        assertEquals(HttpStatus.OK, service.linkRustPlus(caller(), captured()).getStatusCode());

        ArgumentCaptor<RustPlusCredentials> saved = ArgumentCaptor.forClass(RustPlusCredentials.class);
        verify(credentialsRepository).save(saved.capture());
        assertEquals("rustplus-mono-dev", saved.getValue().getDevice_id());
        assertEquals(fresh, saved.getValue().getRustplus_auth_token());
        verify(tokens).pushToNode(user, fresh);
    }

    // ---- the linked account must be the sign-in account ------------------------

    /** Without a Steam login there is nothing to match the token to: refused before node registers anything. */
    @Test
    void aLinkWithoutASteamLoginIsRefusedBeforeNodeIsAsked() {
        user.setSteamId(null);

        var res = service.linkRustPlus(caller(), captured());

        assertEquals(HttpStatus.CONFLICT, res.getStatusCode());
        assertEquals("Sign in with Steam first, then link Rust+ with the same Steam account.", res.getBody());
        verifyNoInteractions(restTemplate, credentialsRepository);
        verify(tokens, never()).pushToNode(any(), any());
    }

    /** Facepunch handed back a token for ANOTHER Steam account: nothing saved, no listener, nothing to node. */
    @Test
    void aLinkOfAnotherSteamAccountIsRefusedAndNothingIsSaved() {
        nodeRegisters(token("76561198000000099", 1_789_000_000L, 1_790_209_600L));

        var res = service.linkRustPlus(caller(), captured());

        assertEquals(HttpStatus.CONFLICT, res.getStatusCode());
        assertEquals("Link Rust+ with the same Steam account you use to sign in to Rustbot.", res.getBody());
        verify(credentialsRepository, never()).save(any());
        verify(restTemplate, never()).postForObject(contains("/user/fcmListen"), any(), any(Class.class));
        verify(tokens, never()).pushToNode(any(), any());
    }

    /**
     * The captured token already names another Steam account: refused BEFORE node
     * runs push/register, which would otherwise have replaced that account's real
     * owner's push registration on this stack.
     */
    @Test
    void aCapturedTokenForAnotherSteamAccountIsRefusedBeforeNodeIsAsked() {
        var res = service.linkRustPlus(caller(), token("76561198000000099", 1_788_900_000L, 1_790_109_600L));

        assertEquals(HttpStatus.CONFLICT, res.getStatusCode());
        assertEquals("Link Rust+ with the same Steam account you use to sign in to Rustbot.", res.getBody());
        verifyNoInteractions(restTemplate, credentialsRepository);
        verify(tokens, never()).pushToNode(any(), any());
    }

    @Test
    void anUnreadableCapturedTokenNeverReachesNode() {
        assertEquals(HttpStatus.CONFLICT, service.linkRustPlus(caller(), "not-a-token").getStatusCode());
        verifyNoInteractions(restTemplate, credentialsRepository);
    }

    @Test
    void anUnreadableLinkedTokenIsAMismatchToo() {
        nodeRegisters("not-a-token");

        assertEquals(HttpStatus.CONFLICT, service.linkRustPlus(caller(), captured()).getStatusCode());
        verify(credentialsRepository, never()).save(any());
    }

    /** node-bot counts Facepunch's 4xx/429 on the link flow toward its gate as link:<userId>. */
    @Test
    void theRegisterCallCarriesTheCallersUserId() {
        nodeRegisters(token(STEAM, 1_789_000_000L, 1_790_209_600L));

        service.linkRustPlus(caller(), captured());

        @SuppressWarnings("unchecked")
        ArgumentCaptor<Map<String, Object>> body = ArgumentCaptor.forClass(Map.class);
        verify(restTemplate).postForObject(eq("http://node/user/fcmRegister"), body.capture(),
                eq(RustPlusCredentials.class));
        assertEquals(Map.of("authToken", captured(), "userId", "u1"), body.getValue());
    }

    /** Five tries per rolling hour; the sixth is a 429 that never reaches node-bot. */
    @Test
    void linkingIsLimitedToFiveAttemptsPerRollingHour() {
        nodeRegisters(token(STEAM, 1_789_000_000L, 1_790_209_600L));
        for (int i = 0; i < 5; i++) {
            assertEquals(HttpStatus.OK, service.linkRustPlus(caller(), captured()).getStatusCode());
            clock += 60_000;
        }

        var refused = service.linkRustPlus(caller(), captured());

        assertEquals(HttpStatus.TOO_MANY_REQUESTS, refused.getStatusCode());
        assertTrue(refused.getBody().startsWith("Too many attempts to link Rust+. Try again in"));
        assertFalse(refused.getBody().contains("\u2014"), "no em dash in user-visible copy");
        assertNotNull(refused.getHeaders().getFirst("Retry-After"));
        verify(restTemplate, times(5)).postForObject(eq("http://node/user/fcmRegister"), any(),
                eq(RustPlusCredentials.class));

        clock += 56 * 60_000;    // the first attempt is now more than an hour old
        assertEquals(HttpStatus.OK, service.linkRustPlus(caller(), captured()).getStatusCode());
    }

    @Test
    void theLimitIsPerUser() {
        LinkAttemptLimiter limiter = new LinkAttemptLimiter();
        for (int i = 0; i < 5; i++) assertEquals(0, limiter.tryAcquire("a", 1000 + i));
        assertTrue(limiter.tryAcquire("a", 2000) > 0);
        assertEquals(0, limiter.tryAcquire("b", 2000));
        assertEquals(0, limiter.tryAcquire("a", 1000 + LinkAttemptLimiter.WINDOW_MS));
    }

    /**
     * An upload is unverified: Facepunch never saw its token on this path. It is
     * marked so that nothing uses it for the relay or a refresh, and it is never
     * handed to node-bot.
     */
    @Test
    void anUploadIsMarkedAndNeverHandedToNode() {
        RustPlusCredentials upload = blob(token(STEAM, 1, 2), "rustplus-mono");   // a claimed device is ignored
        upload.setAuthTokenRejectedAt(5L);       // client-supplied bookkeeping is dropped

        service.uploadCredentials(caller(), upload);

        ArgumentCaptor<RustPlusCredentials> saved = ArgumentCaptor.forClass(RustPlusCredentials.class);
        verify(credentialsRepository).save(saved.capture());
        assertEquals(RustPlusTokens.UPLOADED_DEVICE_ID, saved.getValue().getDevice_id());
        assertNull(saved.getValue().getAuthTokenRejectedAt());
        verify(tokens, never()).pushToNode(any(), any());
    }

    // ---- GET /user/rustplusLink ----------------------------------------------

    static final long NOW = 1_789_100_000_000L;      // between the test tokens' iss and exp

    @Test
    void neverLinked() {
        assertEquals(false, UserService.linkStatus(user, null, NOW).get("linked"));
        assertEquals(false, UserService.linkStatus(user, null, NOW).get("rejected"));
        assertNull(UserService.linkStatus(user, null, NOW).get("reason"));
    }

    @Test
    void reasonExplainsWhyTheRelayCannotUseTheLink() {
        RustPlusCredentials good = blob(token(STEAM, 1_789_000_000L, 1_790_209_600L), null);
        assertNull(UserService.linkStatus(user, good, NOW).get("reason"));

        User noSteam = new User();
        assertEquals("no_steam_login", UserService.linkStatus(noSteam, good, NOW).get("reason"));
        assertEquals("no_steam_login", UserService.linkStatus(noSteam, null, NOW).get("reason"),
                "also before linking: it is what a link attempt would answer");

        RustPlusCredentials foreign = blob(token("76561198000000099", 1_789_000_000L, 1_790_209_600L), null);
        assertEquals("steam_mismatch", UserService.linkStatus(user, foreign, NOW).get("reason"));

        RustPlusCredentials refused = blob(token(STEAM, 1_789_000_000L, 1_790_209_600L), null);
        refused.setAuthTokenRejectedAt(1_789_050_000_000L);
        assertEquals("rejected", UserService.linkStatus(user, refused, NOW).get("reason"));

        assertEquals("expired", UserService.linkStatus(user, good, 1_790_209_600_000L).get("reason"));
        assertEquals("expired", UserService.linkStatus(user, blob("garbage", null), NOW).get("reason"));
    }

    @Test
    void theStatusEndpointReadsTheCallersOwnLink() {
        user.setCredId("c1");
        when(credentialsRepository.findById("c1"))
                .thenReturn(Optional.of(blob(token("76561198000000099", 1_789_000_000L, 1_790_209_600L), null)));

        assertEquals("steam_mismatch", service.rustplusLink(caller()).getBody().get("reason"));
    }

    @Test
    void aLinkedTokenReportsItsClaimsInEpochMs() {
        RustPlusCredentials c = blob(token(STEAM, 1_789_000_000L, 1_790_209_600L), null);
        c.setAuthTokenRefreshedAt(1_789_500_000_000L);

        Map<String, Object> status = UserService.linkStatus(user, c, NOW);

        assertEquals(true, status.get("linked"));
        assertEquals(STEAM, status.get("steamId"));
        assertEquals(1_789_000_000_000L, status.get("issuedAt"));
        assertEquals(1_790_209_600_000L, status.get("expiresAt"));
        assertEquals(1_789_500_000_000L, status.get("refreshedAt"));
        assertEquals(false, status.get("rejected"));
        assertFalse(status.containsValue(c.getRustplus_auth_token()), "never the token itself");
    }

    @Test
    void aRefusalIsReportedUntilSomethingNewerExists() {
        RustPlusCredentials c = blob(token(STEAM, 1_789_000_000L, 1_790_209_600L), null);
        c.setAuthTokenRejectedAt(1_789_600_000_000L);
        assertEquals(true, UserService.linkStatus(user, c, NOW).get("rejected"));

        c.setAuthTokenRefreshedAt(1_789_700_000_000L);    // a refresh landed after it
        assertEquals(false, UserService.linkStatus(user, c, NOW).get("rejected"));
    }
}
