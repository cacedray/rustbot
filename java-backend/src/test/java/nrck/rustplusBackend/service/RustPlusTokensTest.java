package nrck.rustplusBackend.service;

import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.model.RustPlusCredentials;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.RustPlusCredentialsRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;
import org.springframework.web.client.RestTemplate;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import static nrck.rustplusBackend.service.RustPlusAuthTokenTest.tokenIssued;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/**
 * Which stored token rides {@code /bots/start} as {@code authToken}. Since the
 * 2026-11-07 review: ONLY the bot owner's own link-flow credentials on this
 * stack, and only when the token's (unsigned) steamId claim is the owner's
 * OpenID-verified Steam id and the bot's steam. Everything else is null, so a
 * forged upload or another user's token can never be dialed with.
 */
class RustPlusTokensTest {

    static final String BOT_STEAM = "76561198000000001";
    static final String OTHER_STEAM = "76561198000000002";
    static final long NOW = 1_789_000_000_000L;
    static final String PROD = RustPlusTokens.LEGACY_DEVICE_ID;

    private UserRepository users;
    private RustPlusCredentialsRepository credentials;
    private RestTemplate restTemplate;
    private MongoTemplate mongoTemplate;
    private nrck.rustplusBackend.repo.BotRepository botRepository;
    private RustPlusTokens tokens;
    private final List<RustPlusCredentials> allCredentials = new ArrayList<>();

    @BeforeEach
    void setUp() {
        users = mock(UserRepository.class);
        credentials = mock(RustPlusCredentialsRepository.class);
        restTemplate = mock(RestTemplate.class);
        mongoTemplate = mock(MongoTemplate.class);
        botRepository = mock(nrck.rustplusBackend.repo.BotRepository.class);
        when(credentials.findAll()).thenAnswer(i -> new ArrayList<>(allCredentials));
        when(credentials.findById(anyString())).thenAnswer(i -> allCredentials.stream()
                .filter(c -> c.getId().equals(i.getArgument(0))).findFirst());
        when(credentials.findAllById(any())).thenAnswer(i -> {
            List<String> ids = new ArrayList<>();
            ((Iterable<String>) i.getArgument(0)).forEach(ids::add);
            return allCredentials.stream().filter(c -> ids.contains(c.getId())).toList();
        });
        tokens = tokensOnStack(PROD);
    }

    private RustPlusTokens tokensOnStack(String deviceId) {
        return new RustPlusTokens(users, credentials, restTemplate,
                new BackendConfig.BotConfig("http://node", "ws://node/ws", "key"), mongoTemplate, botRepository,
                deviceId) {
            @Override long now() { return NOW; }
        };
    }

    private RustPlusCredentials creds(String id, String token) {
        RustPlusCredentials c = new RustPlusCredentials();
        c.setId(id);
        c.setRustplus_auth_token(token);
        allCredentials.add(c);
        return c;
    }

    private User user(String id, String credId, String steamId) {
        User u = new User();
        u.setId(id);
        u.setCredId(credId);
        u.setSteamId(steamId);
        when(users.findById(id)).thenReturn(Optional.of(u));
        if (steamId != null) when(users.findBySteamId(steamId)).thenReturn(Optional.of(u));
        return u;
    }

    private static RustPlusBot bot(String ownerId, String steam, String... allowed) {
        RustPlusBot bot = new RustPlusBot();
        bot.setId("bot");
        bot.setOwnerId(ownerId);
        bot.setSteam(steam);
        bot.setAllowedUsers(new ArrayList<>(List.of(allowed)));
        return bot;
    }

    /** A token whose JSON names steamId twice: Jackson would read the last one. */
    private static String duplicateSteamIdToken(String first, String second) {
        long iss = NOW / 1000 - 3600;
        String json = "{\"steamId\":\"" + first + "\",\"steamId\":\"" + second + "\",\"version\":0,\"iss\":"
                + iss + ",\"exp\":" + (iss + 14L * 86_400) + "}";
        return java.util.Base64.getUrlEncoder().withoutPadding()
                .encodeToString(json.getBytes(java.nio.charset.StandardCharsets.UTF_8)) + ".sig";
    }

    @Test
    void theOwnersOwnLinkedTokenIsSent() {
        String ownerToken = tokenIssued(BOT_STEAM, NOW, 1);
        creds("c-owner", ownerToken);
        user("owner", "c-owner", BOT_STEAM);

        assertEquals(ownerToken, tokens.tokenFor(bot("owner", BOT_STEAM)));
    }

    /** The old "shared-with users' credentials" stage: gone. A shared user's token is theirs. */
    @Test
    void aSharedUsersTokenIsNeverUsed() {
        creds("c-owner", tokenIssued(OTHER_STEAM, NOW, 1));
        user("owner", "c-owner", OTHER_STEAM);
        creds("c-mate", tokenIssued(BOT_STEAM, NOW, 1));
        User mate = user("mate", "c-mate", BOT_STEAM);
        when(users.findAllById(List.of("mate"))).thenReturn(List.of(mate));

        assertNull(tokens.tokenFor(bot("owner", BOT_STEAM, "mate")));
    }

    /** The old "anyone's token for this Steam id" stages: gone. */
    @Test
    void anotherUsersTokenForTheSameSteamIdIsNeverUsed() {
        user("owner", null, BOT_STEAM);
        creds("c-stray", tokenIssued(BOT_STEAM, NOW, 2));
        user("victim", "c-stray", BOT_STEAM);

        assertNull(tokens.tokenFor(bot("owner", BOT_STEAM)));
        verify(credentials, never()).findAll();
        verify(users, never()).findBySteamId(anyString());
    }

    /**
     * The review's attack: a user whose verified Steam id is OTHER uploads (or
     * otherwise gets stored) a token CLAIMING the victim's id, and names the
     * victim's id as the bot's steam. The claim is unsigned; the verified id wins.
     */
    @Test
    void aClaimThatIsNotTheOwnersVerifiedSteamIdIsNeverSent() {
        creds("c-owner", tokenIssued(BOT_STEAM, NOW, 1));
        user("owner", "c-owner", OTHER_STEAM);

        assertNull(tokens.tokenFor(bot("owner", BOT_STEAM)));
        assertNull(tokens.tokenFor(bot("owner", OTHER_STEAM)));
    }

    @Test
    void theBotsSteamMustBeTheOwnersVerifiedSteamId() {
        creds("c-owner", tokenIssued(BOT_STEAM, NOW, 1));
        user("owner", "c-owner", BOT_STEAM);

        assertNull(tokens.tokenFor(bot("owner", OTHER_STEAM)));
        assertNull(tokens.tokenFor(bot("owner", null)));
    }

    /** Legacy password accounts have no OpenID-verified Steam id: nothing to check a claim against. */
    @Test
    void anOwnerWithoutAVerifiedSteamIdGetsNull() {
        creds("c-owner", tokenIssued(BOT_STEAM, NOW, 1));
        user("owner", "c-owner", null);

        assertNull(tokens.tokenFor(bot("owner", BOT_STEAM)));
    }

    /** /user/upCred stores whatever was uploaded. It feeds the FCM listener, never the relay. */
    @Test
    void uploadedCredentialsAreNeverSent() {
        RustPlusCredentials uploaded = creds("c-owner", tokenIssued(BOT_STEAM, NOW, 1));
        uploaded.setDevice_id(RustPlusTokens.UPLOADED_DEVICE_ID);
        user("owner", "c-owner", BOT_STEAM);

        assertNull(tokens.tokenFor(bot("owner", BOT_STEAM)));
        assertNull(tokensOnStack(RustPlusTokens.UPLOADED_DEVICE_ID).tokenFor(bot("owner", BOT_STEAM)),
                "not even on a stack misconfigured with that device id");
    }

    /** dev's Mongo is a copy of prod's: a prod registration must never be dialed from dev. */
    @Test
    void aDeviceMismatchMeansNull() {
        RustPlusCredentials c = creds("c-owner", tokenIssued(BOT_STEAM, NOW, 1));
        user("owner", "c-owner", BOT_STEAM);
        RustPlusTokens dev = tokensOnStack("rustplus-mono-dev");

        assertNull(dev.tokenFor(bot("owner", BOT_STEAM)), "absent device_id is prod's");
        c.setDevice_id("rustplus-mono");
        assertNull(dev.tokenFor(bot("owner", BOT_STEAM)));
        c.setDevice_id("rustplus-mono-dev");
        assertNotNull(dev.tokenFor(bot("owner", BOT_STEAM)));
        assertNull(tokens.tokenFor(bot("owner", BOT_STEAM)), "and a dev registration is not prod's");
    }

    @Test
    void aTokenWithADuplicatedSteamIdIsNeverSent() {
        creds("c-owner", duplicateSteamIdToken(OTHER_STEAM, BOT_STEAM));
        user("owner", "c-owner", BOT_STEAM);

        assertNull(tokens.tokenFor(bot("owner", BOT_STEAM)));
    }

    /** Only an expired one exists: null, which node-bot turns into relink_needed without dialing. */
    @Test
    void anExpiredTokenIsNeverSent() {
        creds("c-owner", tokenIssued(BOT_STEAM, NOW, 30));
        user("owner", "c-owner", BOT_STEAM);

        assertNull(tokens.tokenFor(bot("owner", BOT_STEAM)));
    }

    /**
     * A token Facepunch refused must never reach Facepunch again: every such dial
     * counts toward the relay gate.
     */
    @Test
    void aRefusedTokenIsNeverSent() {
        RustPlusCredentials refused = creds("c-owner", tokenIssued(BOT_STEAM, NOW, 3));
        refused.setAuthTokenRejectedAt(NOW - 1000);
        user("owner", "c-owner", BOT_STEAM);

        assertNull(tokens.tokenFor(bot("owner", BOT_STEAM)));
    }

    @Test
    void usableOnStackIsTheDeviceRule() {
        RustPlusCredentials legacy = new RustPlusCredentials();
        assertTrue(RustPlusTokens.usableOnStack(legacy, PROD));
        assertFalse(RustPlusTokens.usableOnStack(legacy, "rustplus-mono-dev"));
        legacy.setDevice_id(" ");
        assertTrue(RustPlusTokens.usableOnStack(legacy, PROD), "blank reads as absent");
        RustPlusCredentials uploaded = new RustPlusCredentials();
        uploaded.setDevice_id(RustPlusTokens.UPLOADED_DEVICE_ID);
        assertFalse(RustPlusTokens.usableOnStack(uploaded, RustPlusTokens.UPLOADED_DEVICE_ID));
        assertFalse(RustPlusTokens.usableOnStack(null, PROD));
    }

    // ---- POST /system/authTokenRejected ----------------------------------------

    private static long issOf(String token) {
        return RustPlusAuthToken.decode(token).orElseThrow().issuedAtSec();
    }

    @Test
    void aRelayRefusalMarksExactlyTheDocumentsHoldingThatToken() {
        String refusedToken = tokenIssued(BOT_STEAM, NOW, 3);
        creds("c1", refusedToken);
        User u1 = user("u1", "c1", BOT_STEAM);
        creds("c2", refusedToken);                          // a second account linked to the same token
        User u2 = user("u2", "c2", null);
        creds("c-newer", tokenIssued(BOT_STEAM, NOW, 1));   // a newer link/refresh of the same account
        User u3 = user("u3", "c-newer", null);
        creds("c-other", tokenIssued(OTHER_STEAM, NOW, 3)); // same issue time, another account
        User u4 = user("u4", "c-other", null);
        creds("c-orphan", refusedToken);                    // nobody points at it
        when(users.findAll()).thenReturn(List.of(u1, u2, u3, u4));

        assertEquals(2, tokens.markRejected(BOT_STEAM, issOf(refusedToken), 403));

        ArgumentCaptor<Query> query = ArgumentCaptor.forClass(Query.class);
        ArgumentCaptor<Update> update = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate, times(2)).updateFirst(query.capture(), update.capture(), eq(RustPlusCredentials.class));
        assertEquals(List.of("c1", "c2"), query.getAllValues().stream()
                .map(q -> q.getQueryObject().getString("_id")).toList());
        // the write repeats both conditions: still unmarked, still this token
        assertTrue(query.getValue().getQueryObject().containsKey("authTokenRejectedAt"));
        assertEquals(refusedToken, query.getValue().getQueryObject().get("rustplus_auth_token"));
        assertEquals(NOW, ((org.bson.Document) update.getValue().getUpdateObject().get("$set"))
                .get("authTokenRejectedAt"));
    }

    /** A stale report about an old token must never mark the newer link that replaced it. */
    @Test
    void aDifferentIssIsNeverMarked() {
        String current = tokenIssued(BOT_STEAM, NOW, 1);
        creds("c1", current);
        User u = user("u1", "c1", BOT_STEAM);
        when(users.findAll()).thenReturn(List.of(u));

        assertEquals(0, tokens.markRejected(BOT_STEAM, issOf(current) - 7 * 86_400, 403));
        verifyNoInteractions(mongoTemplate);
    }

    @Test
    void anAlreadyMarkedDocumentKeepsItsFirstStamp() {
        String token = tokenIssued(BOT_STEAM, NOW, 3);
        RustPlusCredentials c = creds("c1", token);
        c.setAuthTokenRejectedAt(NOW - 60_000);
        User u = user("u1", "c1", BOT_STEAM);
        when(users.findAll()).thenReturn(List.of(u));

        assertEquals(0, tokens.markRejected(BOT_STEAM, issOf(token), 403));
        verifyNoInteractions(mongoTemplate);
    }

    /** Only the OpenID-verified login counts; a stored token's claim is unsigned and never consulted. */
    @Test
    void ownSteamAccountIsOnlyTheVerifiedLogin() {
        creds("c1", tokenIssued(OTHER_STEAM, NOW, 1));
        user("u1", "c1", BOT_STEAM);

        assertTrue(tokens.isOwnSteamAccount("u1", BOT_STEAM), "the Steam login");
        assertFalse(tokens.isOwnSteamAccount("u1", OTHER_STEAM), "a linked token's claim is not proof");
        assertFalse(tokens.isOwnSteamAccount("u1", "76561198000000099"));
        assertFalse(tokens.isOwnSteamAccount("nobody", BOT_STEAM));
        user("legacy", "c1", null);
        assertFalse(tokens.isOwnSteamAccount("legacy", OTHER_STEAM), "no verified id, nothing is own");
    }

    @Test
    void refreshableOnStackNeedsAPresentDeviceId() {
        RustPlusCredentials legacy = new RustPlusCredentials();
        assertFalse(RustPlusTokens.refreshableOnStack(legacy, PROD),
                "absent: a prod link, or a rustplus.js upload; cannot tell, never refreshed");
        assertTrue(RustPlusTokens.usableOnStack(legacy, PROD), "...but still dialable on prod");
        legacy.setDevice_id(" ");
        assertFalse(RustPlusTokens.refreshableOnStack(legacy, PROD));
        RustPlusCredentials prod = new RustPlusCredentials();
        prod.setDevice_id(PROD);
        assertTrue(RustPlusTokens.refreshableOnStack(prod, PROD));
        assertFalse(RustPlusTokens.refreshableOnStack(prod, "rustplus-mono-dev"));
        RustPlusCredentials uploaded = new RustPlusCredentials();
        uploaded.setDevice_id(RustPlusTokens.UPLOADED_DEVICE_ID);
        assertFalse(RustPlusTokens.refreshableOnStack(uploaded, RustPlusTokens.UPLOADED_DEVICE_ID));
    }

    // ---- POST node /user/authToken {token, botIds} -----------------------------

    private static RustPlusBot owned(String id, String ownerId, String steam, boolean running) {
        RustPlusBot b = bot(ownerId, steam);
        b.setId(id);
        b.setRunning(running);
        return b;
    }

    @Test
    void theTokenGoesToTheUsersOwnRunningBotsOfThatAccount() {
        User u = user("u1", "c1", BOT_STEAM);
        String token = tokenIssued(BOT_STEAM, NOW, 0);
        when(botRepository.findByOwnerId("u1")).thenReturn(List.of(
                owned("run-1", "u1", BOT_STEAM, true),
                owned("stopped", "u1", BOT_STEAM, false),
                owned("other-account", "u1", OTHER_STEAM, true),
                owned("run-2", "u1", BOT_STEAM, true)));

        assertEquals(List.of("run-1", "run-2"), tokens.pushToNode(u, token));

        verify(restTemplate).postForObject(eq("http://node/user/authToken"),
                eq(Map.of("token", token, "botIds", List.of("run-1", "run-2"))), eq(String.class));
    }

    /** No bot that may take it: no call at all. */
    @Test
    void noQualifyingBotMeansNoCall() {
        User u = user("u1", "c1", BOT_STEAM);
        when(botRepository.findByOwnerId("u1")).thenReturn(List.of(owned("stopped", "u1", BOT_STEAM, false)));

        assertTrue(tokens.pushToNode(u, tokenIssued(BOT_STEAM, NOW, 0)).isEmpty());
        assertTrue(tokens.pushToNode(u, null).isEmpty());
        assertTrue(tokens.pushToNode(null, tokenIssued(BOT_STEAM, NOW, 0)).isEmpty());
        verifyNoInteractions(restTemplate);
    }

    /** A token claiming another account than the user's verified one goes to no bot. */
    @Test
    void aTokenForAnotherAccountThanTheVerifiedOneGoesNowhere() {
        User u = user("u1", "c1", OTHER_STEAM);
        when(botRepository.findByOwnerId("u1")).thenReturn(List.of(owned("run-1", "u1", BOT_STEAM, true)));

        assertTrue(tokens.pushToNode(u, tokenIssued(BOT_STEAM, NOW, 0)).isEmpty());
        assertTrue(RustPlusTokens.botIdsFor(user("legacy", null, null), tokenIssued(BOT_STEAM, NOW, 0),
                List.of(owned("run-1", "legacy", BOT_STEAM, true))).isEmpty(), "no Steam login, no bots");
        verifyNoInteractions(restTemplate);
    }

    /** Only the user's OWN bots, even if a list somehow held someone else's. */
    @Test
    void botsOwnedBySomeoneElseNeverQualify() {
        User u = user("u1", "c1", BOT_STEAM);
        assertEquals(List.of("mine"), RustPlusTokens.botIdsFor(u, tokenIssued(BOT_STEAM, NOW, 0),
                List.of(owned("mine", "u1", BOT_STEAM, true), owned("theirs", "u2", BOT_STEAM, true))));
    }
}
