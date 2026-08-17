package nrck.rustplusBackend.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.web.client.RestTemplate;
import org.springframework.web.socket.CloseStatus;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;
import org.springframework.web.socket.handler.SessionLimitExceededException;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

/**
 * Subscription bookkeeping + access + envelope shape for the live-dashboard
 * fan-out. The 2s poll loop itself is exercised only via its lifecycle flag
 * (isPolling) — the fetch/push path is verified end-to-end on the test stack.
 */
class DashboardStreamServiceTest {

    private BotRepository botRepository;
    private UserRepository userRepository;
    private ChatLogService chatLogService;
    private RestTemplate restTemplate;
    private DashboardStreamService service;

    private static final String BOT_ID = "bot-1";

    @BeforeEach
    void setUp() {
        botRepository = mock(BotRepository.class);
        userRepository = mock(UserRepository.class);
        chatLogService = mock(ChatLogService.class);
        restTemplate = mock(RestTemplate.class);
        // Poll fetches answer "bot offline" so async pushes never explode.
        when(restTemplate.getForObject(anyString(), eq(String.class))).thenReturn("null");
        // The real revocation read, over the same mocked repository: this test is
        // about what a subscriber may still receive, and stubbing that answer
        // would be stubbing the thing under test.
        service = new DashboardStreamService(botRepository, userRepository, chatLogService,
                new SessionService(userRepository, mock(ApplicationEventPublisher.class),
                        mock(org.springframework.data.mongodb.core.MongoTemplate.class)),
                restTemplate,
                new BackendConfig.BotConfig("http://node:2266", "ws://node:7090/ws", "test-control-key"),
                // Real policy over the mocked repos — the access rule is part of
                // what these tests exercise. No friendships stubbed = none exist.
                new BotAccessPolicy(userRepository, mock(nrck.rustplusBackend.repo.FriendshipRepository.class)));
    }

    private User user(String id, String... authorities) {
        User user = new User();
        user.setId(id);
        user.setUsername("u-" + id);
        for (String a : authorities) user.addAuthority(a);
        when(userRepository.findByUsername(user.getUsername())).thenReturn(Optional.of(user));
        return user;
    }

    private RustPlusBot bot(String ownerId, List<String> allowed) {
        RustPlusBot bot = new RustPlusBot();
        bot.setId(BOT_ID);
        bot.setOwnerId(ownerId);
        bot.setAllowedUsers(new ArrayList<>(allowed));
        when(botRepository.findById(BOT_ID)).thenReturn(Optional.of(bot));
        return bot;
    }

    /** A socket as the handshake leaves it: username plus the token version it was accepted at. */
    private WebSocketSession session(String username, Integer tokenVersion) {
        WebSocketSession session = mock(WebSocketSession.class);
        when(session.isOpen()).thenReturn(true);
        when(session.getId()).thenReturn("s-" + System.identityHashCode(session));
        Map<String, Object> attributes = new HashMap<>();
        attributes.put("user", username);
        if (tokenVersion != null) attributes.put("tv", tokenVersion);
        when(session.getAttributes()).thenReturn(attributes);
        return session;
    }

    private WebSocketSession session(String username) {
        return session(username, 0);
    }

    /** Force the ~30s re-check without waiting for 15 real poll ticks. */
    private void runAccessRecheck() {
        for (int i = 0; i < DashboardStreamService.ACCESS_RECHECK_TICKS; i++) service.tick();
    }

    @Test
    void accessAllowsOwnerSharedAndAdminOnly() {
        bot("owner", List.of("friend"));
        user("owner");
        user("friend");
        user("stranger");
        user("root", "admin");

        assertTrue(service.hasDashboardAccess("u-owner", BOT_ID));
        assertTrue(service.hasDashboardAccess("u-friend", BOT_ID));
        assertFalse(service.hasDashboardAccess("u-stranger", BOT_ID));
        assertTrue(service.hasDashboardAccess("u-root", BOT_ID)); // admin, any bot
        assertFalse(service.hasDashboardAccess("u-owner", "no-such-bot"));
        assertFalse(service.hasDashboardAccess("ghost", BOT_ID)); // unknown user
    }

    @Test
    void deniedSubscribeSendsForbiddenAndRegistersNothing() throws Exception {
        bot("owner", List.of());
        user("stranger");
        WebSocketSession session = session("u-stranger");

        service.subscribe(session, "u-stranger", BOT_ID);

        assertTrue(service.subscribersOf(BOT_ID).isEmpty());
        assertFalse(service.isPolling());
        verify(session).sendMessage(argThat((TextMessage m) ->
                m.getPayload().contains("\"error\":\"forbidden\"")));
    }

    @Test
    void subscribeLifecycleArmsAndCancelsThePoll() {
        bot("owner", List.of());
        user("owner");
        WebSocketSession a = session("u-owner");
        WebSocketSession b = session("u-owner");

        service.subscribe(a, "u-owner", BOT_ID);
        service.subscribe(b, "u-owner", BOT_ID);
        assertEquals(2, service.subscribersOf(BOT_ID).size());
        assertTrue(service.isPolling());

        service.unsubscribe(a, BOT_ID);
        assertEquals(1, service.subscribersOf(BOT_ID).size());
        assertTrue(service.isPolling()); // still one viewer

        service.unsubscribe(b, BOT_ID);
        assertTrue(service.subscribersOf(BOT_ID).isEmpty());
        assertFalse(service.isPolling()); // last viewer gone -> poll stops
    }

    @Test
    void dropSessionSweepsEveryBot() {
        bot("owner", List.of());
        user("owner");
        WebSocketSession session = session("u-owner");

        service.subscribe(session, "u-owner", BOT_ID);
        assertTrue(service.isPolling());

        service.dropSession(session);
        assertTrue(service.subscribersOf(BOT_ID).isEmpty());
        assertFalse(service.isPolling());
    }

    @Test
    void envelopeShapes() throws Exception {
        ObjectMapper mapper = new ObjectMapper();

        String ok = service.buildEnvelope(BOT_ID, mapper.readTree("{\"now\":123}"), null, null);
        assertEquals("{\"type\":\"dashboard\",\"botId\":\"bot-1\",\"snapshot\":{\"now\":123}}", ok);

        String withChat = service.buildEnvelope(BOT_ID, mapper.readTree("{}"),
                mapper.readTree("[{\"message\":\"hi\"}]"), null);
        assertTrue(withChat.contains("\"chat\":[{\"message\":\"hi\"}]"));

        String offline = service.buildEnvelope(BOT_ID, null, null, "bot-offline");
        assertEquals("{\"type\":\"dashboard\",\"botId\":\"bot-1\",\"snapshot\":null,\"error\":\"bot-offline\"}", offline);

        String unreachable = service.buildEnvelope(BOT_ID, null, null, "node-unreachable");
        assertTrue(unreachable.contains("\"error\":\"node-unreachable\""));
    }

    /**
     * The revocation gap: the handshake attribute outlives the token it came
     * from, so re-checking only the SHARE let a banned account keep streaming
     * team positions, map markers and chat for as long as it held the socket
     * open. Every one of these is a way an account stops being allowed to hold
     * a stream while its subscription looks untouched.
     */
    @Test
    void recheckDropsSubscribersWhoseAccountWentBad() {
        RustPlusBot bot = bot("owner", List.of("shared", "banned", "revoked"));
        user("owner");
        user("shared");
        User banned = user("banned");
        User revoked = user("revoked");

        WebSocketSession ownerSession = session("u-owner");
        WebSocketSession sharedSession = session("u-shared");
        WebSocketSession bannedSession = session("u-banned");
        WebSocketSession revokedSession = session("u-revoked");
        for (WebSocketSession s : List.of(ownerSession, sharedSession, bannedSession, revokedSession)) {
            service.subscribe(s, (String) s.getAttributes().get("user"), BOT_ID);
        }
        assertEquals(4, service.subscribersOf(BOT_ID).size());

        banned.setEnabled(false);                          // admin ban
        revoked.setTokenVersion(1);                        // "log out everywhere"
        bot.setAllowedUsers(new ArrayList<>(List.of("banned", "revoked"))); // share revoked
        runAccessRecheck();

        assertEquals(1, service.subscribersOf(BOT_ID).size());
        assertTrue(service.subscribersOf(BOT_ID).contains(ownerSession));
    }

    /** A socket that predates the token-version snapshot cannot be proven current. */
    @Test
    void sessionWithNoTokenVersionCannotSubscribe() {
        bot("owner", List.of());
        user("owner");
        WebSocketSession session = session("u-owner", null);

        service.subscribe(session, "u-owner", BOT_ID);
        assertTrue(service.subscribersOf(BOT_ID).isEmpty());
    }

    /**
     * Revocation also has to bite a NEW subscribe on an already-open socket —
     * the stale token is still the only thing that socket ever presented.
     */
    @Test
    void subscribeRefusedOnceTheTokenHasBeenRevoked() throws Exception {
        bot("owner", List.of());
        User owner = user("owner");
        WebSocketSession session = session("u-owner", 0);
        owner.setTokenVersion(1);

        service.subscribe(session, "u-owner", BOT_ID);

        assertTrue(service.subscribersOf(BOT_ID).isEmpty());
        verify(session).sendMessage(argThat((TextMessage m) ->
                m.getPayload().contains("\"error\":\"forbidden\"")));
    }

    /**
     * The whole point of the send guard, from this side: this tick runs on the
     * ONE thread that serves every watched bot, so a viewer that cannot take its
     * frame has to lose its subscription rather than hold the loop. The others
     * are served in the same tick.
     */
    @Test
    void aViewerThatCannotTakeItsFrameIsDroppedAndTheOthersStillGetTheirs() throws Exception {
        bot("owner", List.of("friend"));
        user("owner");
        user("friend");
        WebSocketSession stalled = session("u-owner");
        WebSocketSession healthy = session("u-friend");
        doThrow(new SessionLimitExceededException("send time exceeded", CloseStatus.SESSION_NOT_RELIABLE))
                .when(stalled).sendMessage(any());

        service.subscribe(stalled, "u-owner", BOT_ID);
        service.subscribe(healthy, "u-friend", BOT_ID);
        service.tick();

        assertFalse(service.subscribersOf(BOT_ID).contains(stalled));
        assertTrue(service.subscribersOf(BOT_ID).contains(healthy));
        verify(stalled, atLeastOnce()).close(any(CloseStatus.class));
        verify(healthy, atLeastOnce()).sendMessage(any(TextMessage.class));
        verify(healthy, never()).close(any());
    }

    @Test
    void subscribeIgnoresBlankBotIds() {
        WebSocketSession session = mock(WebSocketSession.class); // unstubbed on purpose
        service.subscribe(session, "u-any", null);
        service.subscribe(session, "u-any", "");
        assertFalse(service.isPolling());
        verifyNoInteractions(session);
    }
}
