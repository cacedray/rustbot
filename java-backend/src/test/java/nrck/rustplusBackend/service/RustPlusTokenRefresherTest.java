package nrck.rustplusBackend.service;

import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.model.RustPlusCredentials;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.RustPlusCredentialsRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.bson.Document;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.HttpServerErrorException;
import org.springframework.web.client.ResourceAccessException;
import org.springframework.web.client.RestTemplate;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static nrck.rustplusBackend.service.RustPlusAuthTokenTest.tokenIssued;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/**
 * The weekly refresh (docs/rustplus-relay.md section 6). Every call it makes
 * reaches companion-rust.facepunch.com and counts toward node-bot's relay gate,
 * so most of what is pinned here is when it must NOT call.
 */
class RustPlusTokenRefresherTest {

    static final long NOW = 1_789_000_000_000L;
    static final String STEAM_A = "76561198000000001";
    static final String STEAM_B = "76561198000000002";
    static final String DEVICE = RustPlusTokens.LEGACY_DEVICE_ID;

    private UserRepository userRepository;
    private RustPlusCredentialsRepository credentialsRepository;
    private MongoTemplate mongoTemplate;
    private RestTemplate restTemplate;
    private RustPlusTokens tokens;
    private RustPlusTokenRefresher refresher;
    private final List<User> users = new ArrayList<>();
    private final List<RustPlusCredentials> creds = new ArrayList<>();
    private final List<Long> pauses = new ArrayList<>();

    @BeforeEach
    void setUp() {
        userRepository = mock(UserRepository.class);
        credentialsRepository = mock(RustPlusCredentialsRepository.class);
        mongoTemplate = mock(MongoTemplate.class);
        restTemplate = mock(RestTemplate.class);
        tokens = mock(RustPlusTokens.class);
        when(userRepository.findAll()).thenAnswer(i -> new ArrayList<>(users));
        when(credentialsRepository.findAllById(any())).thenAnswer(i -> new ArrayList<>(creds));
        when(credentialsRepository.existsById(anyString())).thenReturn(true);
        refresher = new RustPlusTokenRefresher(userRepository, credentialsRepository, mongoTemplate, restTemplate,
                new BackendConfig.BotConfig("http://node", "ws://node/ws", "key"), tokens) {
            @Override long now() { return NOW; }
            @Override void pause(long ms) { pauses.add(ms); }
        };
    }

    private RustPlusCredentials linked(String userId, String credId, String token) {
        RustPlusCredentials c = new RustPlusCredentials();
        c.setId(credId);
        c.setRustplus_auth_token(token);
        c.setExpo_push_token("ExponentPushToken[" + credId + "]");
        c.setDevice_id(DEVICE);         // linked on this stack since device_id exists
        creds.add(c);
        User u = new User();
        u.setId(userId);
        u.setCredId(credId);
        users.add(u);
        return c;
    }

    private void nodeAnswers(String token) throws Exception {
        when(restTemplate.postForObject(eq("http://node/user/refreshAuthToken"), any(), eq(String.class)))
                .thenReturn("{\"token\":\"" + token + "\"}");
    }

    private void nodeRefuses(int status, String body) {
        RuntimeException e = status >= 500
                ? HttpServerErrorException.create(HttpStatus.valueOf(status), "x", new HttpHeaders(), body.getBytes(), null)
                : HttpClientErrorException.create(HttpStatus.valueOf(status), "x", new HttpHeaders(), body.getBytes(), null);
        when(restTemplate.postForObject(eq("http://node/user/refreshAuthToken"), any(), eq(String.class)))
                .thenThrow(e);
    }

    // ---- selection ----------------------------------------------------------

    @Test
    void aWeekOldValidTokenIsDueAndAYoungerOneIsNot() {
        RustPlusCredentials old = linked("u1", "c1", tokenIssued(STEAM_A, NOW, 7.1));
        linked("u2", "c2", tokenIssued(STEAM_B, NOW, 6.9));

        assertEquals(List.of(old), RustPlusTokenRefresher.selectDue(users, creds, NOW, 7, DEVICE));
    }

    /** The last refresh is the clock once there has been one, not the token's iss. */
    @Test
    void theLastRefreshResetsTheClock() {
        RustPlusCredentials c = linked("u1", "c1", tokenIssued(STEAM_A, NOW, 10));
        c.setAuthTokenRefreshedAt(NOW - 2 * RustPlusTokenRefresher.DAY_MS);

        assertTrue(RustPlusTokenRefresher.selectDue(users, creds, NOW, 7, DEVICE).isEmpty());
    }

    /** The "10 users whose tokens expired weeks ago": only a re-link helps them. */
    @Test
    void anExpiredTokenIsNeverRefreshed() {
        linked("u1", "c1", tokenIssued(STEAM_A, NOW, 15));

        assertTrue(RustPlusTokenRefresher.selectDue(users, creds, NOW, 7, DEVICE).isEmpty());
    }

    @Test
    void aRefusedTokenIsNeverRetried() {
        RustPlusCredentials c = linked("u1", "c1", tokenIssued(STEAM_A, NOW, 8));
        c.setAuthTokenRejectedAt(NOW - 1000);

        assertTrue(RustPlusTokenRefresher.selectDue(users, creds, NOW, 7, DEVICE).isEmpty());
    }

    /** An orphan from an old re-link holds an old expo token; re-registering it steals pushes. */
    @Test
    void aDocumentNoUserPointsAtIsNeverRefreshed() {
        linked("u1", "c1", tokenIssued(STEAM_A, NOW, 8));
        RustPlusCredentials orphan = new RustPlusCredentials();
        orphan.setId("orphan");
        orphan.setRustplus_auth_token(tokenIssued(STEAM_B, NOW, 8));
        orphan.setExpo_push_token("ExponentPushToken[old]");
        creds.add(orphan);

        assertEquals(List.of("c1"), RustPlusTokenRefresher.selectDue(users, creds, NOW, 7, DEVICE).stream()
                .map(RustPlusCredentials::getId).toList());
    }

    /** Two dashboard accounts on one Steam account: only the current registration is renewed. */
    @Test
    void oneSteamAccountIsRefreshedOnceThroughItsNewestRegistration() {
        linked("u1", "c-older", tokenIssued(STEAM_A, NOW, 9));
        RustPlusCredentials newer = linked("u2", "c-newer", tokenIssued(STEAM_A, NOW, 8));

        assertEquals(List.of(newer), RustPlusTokenRefresher.selectDue(users, creds, NOW, 7, DEVICE));

        // ...and when the newest is not due yet, neither is the older one.
        newer.setAuthTokenRefreshedAt(NOW - RustPlusTokenRefresher.DAY_MS);
        assertTrue(RustPlusTokenRefresher.selectDue(users, creds, NOW, 7, DEVICE).isEmpty());
    }

    /** An upload's token is unverified and its registration another tool's: never refreshed. */
    @Test
    void anUploadIsNeverRefreshed() {
        RustPlusCredentials c = linked("u1", "c1", tokenIssued(STEAM_A, NOW, 8));
        c.setDevice_id(RustPlusTokens.UPLOADED_DEVICE_ID);

        assertTrue(RustPlusTokenRefresher.selectDue(users, creds, NOW, 7, DEVICE).isEmpty());
        assertTrue(refresher.runPass().isEmpty());
        verifyNoInteractions(restTemplate);
    }

    /** dev's copy of prod's credentials is skipped BEFORE any call, not just refused by node. */
    @Test
    void anotherStacksRegistrationIsSkippedBeforeCallingNode() {
        linked("u1", "c-prod", tokenIssued(STEAM_A, NOW, 8));                // device_id rustplus-mono
        RustPlusCredentials dev = linked("u2", "c-dev", tokenIssued(STEAM_B, NOW, 8));
        dev.setDevice_id("rustplus-mono-dev");

        assertEquals(List.of("c-dev"), RustPlusTokenRefresher.selectDue(users, creds, NOW, 7, "rustplus-mono-dev")
                .stream().map(RustPlusCredentials::getId).toList());
        assertEquals(List.of("c-prod"), RustPlusTokenRefresher.selectDue(users, creds, NOW, 7, DEVICE)
                .stream().map(RustPlusCredentials::getId).toList());

        org.springframework.test.util.ReflectionTestUtils.setField(refresher, "stackDeviceId", "rustplus-mono-dev");
        nodeRefuses(409, "{\"error\":\"device_mismatch\"}");
        assertEquals(java.util.Set.of("c-dev"), refresher.runPass().keySet());
    }

    /**
     * Every prod document from before this release has no device_id: a prod link
     * ("rustplus-mono") or a config.json upload the rustplus.js CLI registered
     * under "rustplus.js". The two cannot be told apart, and re-registering the
     * second under this stack's id would double every push. Never refreshed.
     */
    @Test
    void aDocumentWithoutADeviceIdIsNeverRefreshed() {
        RustPlusCredentials legacy = linked("u1", "c1", tokenIssued(STEAM_A, NOW, 8));
        legacy.setDevice_id(null);

        assertTrue(RustPlusTokenRefresher.selectDue(users, creds, NOW, 7, DEVICE).isEmpty());
        assertTrue(refresher.runPass().isEmpty());
        verifyNoInteractions(restTemplate);
    }

    @Test
    void noExpoTokenMeansNothingToReRegister() {
        RustPlusCredentials c = linked("u1", "c1", tokenIssued(STEAM_A, NOW, 8));
        c.setExpo_push_token(null);

        assertTrue(RustPlusTokenRefresher.selectDue(users, creds, NOW, 7, DEVICE).isEmpty());
    }

    // ---- the calls ----------------------------------------------------------

    @Test
    void aSuccessSavesTheTokenAndHandsItToNode() throws Exception {
        RustPlusCredentials c = linked("u1", "c1", tokenIssued(STEAM_A, NOW, 8));
        c.setDevice_id("rustplus-mono");
        String fresh = tokenIssued(STEAM_A, NOW, 0);
        nodeAnswers(fresh);

        assertEquals(Map.of("c1", RustPlusTokenRefresher.Outcome.REFRESHED), refresher.runPass());

        @SuppressWarnings("unchecked")
        ArgumentCaptor<Map<String, Object>> body = ArgumentCaptor.forClass(Map.class);
        verify(restTemplate).postForObject(eq("http://node/user/refreshAuthToken"), body.capture(),
                eq(String.class));
        assertEquals(c.getRustplus_auth_token(), body.getValue().get("authToken"));
        assertEquals("ExponentPushToken[c1]", body.getValue().get("expoPushToken"));
        assertEquals("rustplus-mono", body.getValue().get("deviceId"));

        ArgumentCaptor<Update> update = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate).updateFirst(any(Query.class), update.capture(), eq(RustPlusCredentials.class));
        Document set = (Document) update.getValue().getUpdateObject().get("$set");
        assertEquals(fresh, set.get("rustplus_auth_token"));
        assertEquals(NOW, set.get("authTokenRefreshedAt"));
        verify(tokens).pushToNode(users.get(0), fresh);
    }

    /** A token for a different account, or garbage, is never stored. */
    @Test
    void anAnswerForAnotherAccountIsNotStored() throws Exception {
        linked("u1", "c1", tokenIssued(STEAM_A, NOW, 8));
        nodeAnswers(tokenIssued(STEAM_B, NOW, 0));

        assertEquals(RustPlusTokenRefresher.Outcome.FAILED, refresher.runPass().get("c1"));
        verifyNoInteractions(mongoTemplate);
        verify(tokens, never()).pushToNode(any(), any());
    }

    /** dev's copy of prod's credentials: node-bot refuses, and that is silently fine. */
    @Test
    void aDeviceMismatchIsSkippedAndNothingIsMarked() {
        linked("u1", "c1", tokenIssued(STEAM_A, NOW, 8));
        nodeRefuses(409, "{\"error\":\"device_mismatch\"}");

        assertEquals(RustPlusTokenRefresher.Outcome.SKIPPED, refresher.runPass().get("c1"));
        verifyNoInteractions(mongoTemplate);
    }

    @Test
    void aClosedGateEndsThePass() {
        linked("u1", "c1", tokenIssued(STEAM_A, NOW, 9));
        linked("u2", "c2", tokenIssued(STEAM_B, NOW, 8));
        nodeRefuses(503, "{\"error\":\"gate_closed\"}");

        Map<String, RustPlusTokenRefresher.Outcome> out = refresher.runPass();

        assertEquals(Map.of("c1", RustPlusTokenRefresher.Outcome.STOP), out);
        verify(restTemplate, times(1)).postForObject(anyString(), any(), any(Class.class));
        verifyNoInteractions(mongoTemplate);
    }

    @Test
    void aFacepunchRefusalMarksTheCredentialsAndTheNextAccountStillRuns() {
        linked("u1", "c1", tokenIssued(STEAM_A, NOW, 9));
        linked("u2", "c2", tokenIssued(STEAM_B, NOW, 8));
        nodeRefuses(403, "{\"error\":\"rejected\"}");

        Map<String, RustPlusTokenRefresher.Outcome> out = refresher.runPass();

        assertEquals(RustPlusTokenRefresher.Outcome.REJECTED, out.get("c1"));
        assertEquals(RustPlusTokenRefresher.Outcome.REJECTED, out.get("c2"));
        ArgumentCaptor<Update> update = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate, times(2)).updateFirst(any(Query.class), update.capture(), eq(RustPlusCredentials.class));
        assertEquals(NOW, ((Document) update.getValue().getUpdateObject().get("$set")).get("authTokenRejectedAt"));
        assertEquals(List.of(RustPlusTokenRefresher.GAP_MS), pauses, "sequential, 2s apart");
    }

    /**
     * A second 429 inside the gate's window is how the gate trips; one is enough
     * to stop. But a 429 says nothing about the token: nothing is marked, and
     * tomorrow's pass tries the same accounts again. Only a 403 marks.
     */
    @Test
    void aRateLimitEndsThePassWithoutMarkingAnything() {
        linked("u1", "c1", tokenIssued(STEAM_A, NOW, 9));
        linked("u2", "c2", tokenIssued(STEAM_B, NOW, 8));
        nodeRefuses(429, "{\"error\":\"rate_limited\"}");

        assertEquals(Map.of("c1", RustPlusTokenRefresher.Outcome.STOP), refresher.runPass());
        verifyNoInteractions(mongoTemplate);
        assertEquals(2, RustPlusTokenRefresher.selectDue(users, creds, NOW, 7, DEVICE).size(), "still due tomorrow");
    }

    @Test
    void anUnreachableNodeEndsThePass() {
        linked("u1", "c1", tokenIssued(STEAM_A, NOW, 9));
        linked("u2", "c2", tokenIssued(STEAM_B, NOW, 8));
        when(restTemplate.postForObject(anyString(), any(), eq(String.class)))
                .thenThrow(new ResourceAccessException("connection refused"));

        assertEquals(Map.of("c1", RustPlusTokenRefresher.Outcome.STOP), refresher.runPass());
    }

    /** A re-link during the pass deleted this document: re-registering it would steal the new link's pushes. */
    @Test
    void aDocumentReplacedDuringThePassIsSkipped() {
        linked("u1", "c1", tokenIssued(STEAM_A, NOW, 9));
        when(credentialsRepository.existsById("c1")).thenReturn(false);

        assertEquals(RustPlusTokenRefresher.Outcome.SKIPPED, refresher.runPass().get("c1"));
        verifyNoInteractions(restTemplate);
    }

    @Test
    void disabledMeansNoPassAtAll() {
        linked("u1", "c1", tokenIssued(STEAM_A, NOW, 9));
        org.springframework.test.util.ReflectionTestUtils.setField(refresher, "enabled", false);

        refresher.dailyPass();

        verifyNoInteractions(restTemplate, userRepository);
    }
}
