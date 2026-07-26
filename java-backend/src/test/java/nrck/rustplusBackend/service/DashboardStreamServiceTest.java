package nrck.rustplusBackend.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.web.client.RestTemplate;
import org.springframework.web.socket.TextMessage;
import org.springframework.web.socket.WebSocketSession;

import java.util.ArrayList;
import java.util.List;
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
        service = new DashboardStreamService(botRepository, userRepository, chatLogService,
                restTemplate,
                new BackendConfig.BotConfig("http://node:2266", "ws://node:7090/ws", "test-control-key"));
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

    private WebSocketSession session() {
        WebSocketSession session = mock(WebSocketSession.class);
        when(session.isOpen()).thenReturn(true);
        when(session.getId()).thenReturn("s-" + System.identityHashCode(session));
        return session;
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
        WebSocketSession session = session();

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
        WebSocketSession a = session();
        WebSocketSession b = session();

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
        WebSocketSession session = session();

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

    @Test
    void subscribeIgnoresBlankBotIds() {
        WebSocketSession session = mock(WebSocketSession.class); // unstubbed on purpose
        service.subscribe(session, "u-any", null);
        service.subscribe(session, "u-any", "");
        assertFalse(service.isPolling());
        verifyNoInteractions(session);
    }
}
