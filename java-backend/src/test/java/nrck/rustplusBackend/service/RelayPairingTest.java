package nrck.rustplusBackend.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.RustPlusEventHandler;
import nrck.rustplusBackend.UsrDetails;
import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.ChatLogRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.bson.Document;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.Authentication;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.RestTemplate;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/**
 * Pairing pushes from servers that took the 2026-11-06 hotfix carry no ip/port,
 * only the relay id ({@code id}) and the server name. Before this, the backend
 * saved such a push as a bot with nothing to dial, node-bot refused the start
 * with 400, and the escaping exception reached node-bot as a 403 (see
 * SecurityConfig): nothing was created that could ever connect.
 * docs/rustplus-relay.md sections 7 and 9.
 */
class RelayPairingTest {

    static final String SID = "6f2c3b5e-1111-4a4a-9b9b-0123456789ab";

    private BotRepository botRepository;
    private UserRepository userRepository;
    private RestTemplate restTemplate;
    private MongoTemplate mongoTemplate;
    private RustPlusTokens tokens;
    private RustPlusService service;
    private final List<RustPlusBot> stored = new CopyOnWriteArrayList<>();

    @BeforeEach
    void setUp() {
        botRepository = mock(BotRepository.class);
        userRepository = mock(UserRepository.class);
        restTemplate = mock(RestTemplate.class);
        mongoTemplate = mock(MongoTemplate.class);
        tokens = mock(RustPlusTokens.class);

        when(botRepository.findByOwnerId(anyString())).thenAnswer(i -> new ArrayList<>(stored));
        when(botRepository.save(any(RustPlusBot.class))).thenAnswer(i -> {
            stored.add(i.getArgument(0));
            return i.getArgument(0);
        });
        when(botRepository.findByRunningTrue()).thenReturn(Collections.emptyList());

        User owner = new User();
        owner.setId("owner");
        owner.setUsername("owner");
        owner.setSteamId("76561198000000001");
        when(userRepository.findById("owner")).thenReturn(Optional.of(owner));
        when(tokens.tokenFor(any())).thenReturn("account.token");

        service = new RustPlusService(
                new BackendConfig.BotConfig("http://node", "ws://node/ws", "key"),
                restTemplate, botRepository, userRepository,
                mock(RustPlusEventHandler.class), mock(CacheService.class), mock(ChatLogRepository.class),
                mock(RestoreExecutor.class), mongoTemplate, tokens);
    }

    private static Authentication serviceAccount() {
        UsrDetails details = new UsrDetails("svc", "server", "x", List.of(), 0, true, "server");
        return new UsernamePasswordAuthenticationToken(details, null, details.getAuthorities());
    }

    /** What node-bot's addBotFromFCM sends for an updated server, as Jackson reads it. */
    private static RustPlusBot relayPush(String serverId, String name) throws Exception {
        String json = "{\"steam\":\"76561198000000001\",\"token\":\"-123\""
                + (serverId == null ? "" : ",\"serverId\":\"" + serverId + "\"")
                + (name == null ? "" : ",\"name\":\"" + name + "\"") + "}";
        return new ObjectMapper().readValue(json, RustPlusBot.class);
    }

    private static RustPlusBot bot(String id, String serverId, String ip, String port, String name) {
        RustPlusBot b = new RustPlusBot();
        b.setId(id);
        b.setOwnerId("owner");
        b.setServerId(serverId);
        b.setIp(ip);
        b.setPort(port);
        b.setName(name);
        b.setAllowedUsers(new ArrayList<>());
        return b;
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> startPayloadSent() {
        ArgumentCaptor<Object> body = ArgumentCaptor.forClass(Object.class);
        verify(restTemplate).postForObject(contains("/bots/start?origin=fcm"), body.capture(), eq(String.class));
        return (Map<String, Object>) body.getValue();
    }

    // ---- the live 403 ------------------------------------------------------

    @Test
    void aRelayOnlyPushCreatesARelayBot() throws Exception {
        ResponseEntity<?> res = service.createNewBot(serviceAccount(), relayPush(SID, "[EU] Facepunch 1"), "owner");

        assertEquals(HttpStatus.OK, res.getStatusCode());
        assertEquals(1, stored.size());
        RustPlusBot created = stored.get(0);
        assertEquals(SID, created.getServerId());
        assertNull(created.getIp());
        assertNull(created.getPort());
        assertEquals("[EU] Facepunch 1", created.getName());
        assertTrue(created.isRunning());

        Map<String, Object> payload = startPayloadSent();
        assertEquals(SID, payload.get("serverId"));
        assertEquals("[EU] Facepunch 1", payload.get("name"));
        assertEquals("account.token", payload.get("authToken"));
        assertTrue(payload.containsKey("ip") && payload.get("ip") == null);
        assertEquals(created.getId(), payload.get("id"));
        // The transient token never lands on the persisted document.
        assertFalse(new ObjectMapper().writeValueAsString(created).contains("account.token"));
    }

    /** The owner-only rule DELIBERATELY yields no token: an explicit null, which node reads as relink_needed. */
    @Test
    void noUsableTokenIsAnExplicitNull() throws Exception {
        when(tokens.tokenFor(any())).thenReturn(null);

        service.createNewBot(serviceAccount(), relayPush(SID, "x"), "owner");

        Map<String, Object> payload = startPayloadSent();
        assertTrue(payload.containsKey("authToken"));
        assertNull(payload.get("authToken"));
    }

    /**
     * The lookup itself failed (Mongo): the key is left OUT, so node-bot keeps the
     * token its running instance already has instead of reading a hiccup as
     * "this user must re-link".
     */
    @Test
    void aFailedLookupOmitsTheKey() throws Exception {
        when(tokens.tokenFor(any())).thenThrow(new RuntimeException("mongo timeout"));

        ResponseEntity<?> res = service.createNewBot(serviceAccount(), relayPush(SID, "x"), "owner");

        assertEquals(HttpStatus.OK, res.getStatusCode(), "a start never fails over the lookup");
        assertFalse(startPayloadSent().containsKey("authToken"));
    }

    /**
     * node-bot refusing the start must come back as what it is. It escaped as an
     * exception before, which the error dispatch reported as 403, which node-bot
     * reads as "my token was rejected".
     */
    @Test
    void aRefusedNodeStartIsA502NotAnException() throws Exception {
        when(restTemplate.postForObject(contains("/bots/start"), any(), eq(String.class)))
                .thenThrow(HttpClientErrorException.create(HttpStatus.BAD_REQUEST, "Bad Request", new org.springframework.http.HttpHeaders(),
                        "{\"error\":\"Incomplete Json/Bot data\"}".getBytes(), null));

        ResponseEntity<?> res = service.createNewBot(serviceAccount(), relayPush(SID, "x"), "owner");

        assertEquals(HttpStatus.BAD_GATEWAY, res.getStatusCode());
        assertEquals(1, stored.size(), "the bot is saved; the restore pass or a dashboard start brings it up");
    }

    @Test
    void aPushWithNoServerAtAllIsRefusedAndSavesNothing() throws Exception {
        RustPlusBot push = relayPush(null, "x");
        push.setIp("undefined");     // a JS undefined that went through string concatenation
        push.setPort("1234");

        ResponseEntity<?> res = service.createNewBot(serviceAccount(), push, "owner");

        assertEquals(HttpStatus.BAD_REQUEST, res.getStatusCode());
        assertTrue(stored.isEmpty());
        verifyNoInteractions(restTemplate);
    }

    @Test
    void onlyTheServiceAccountMayPairForSomeoneElse() throws Exception {
        UsrDetails someone = new UsrDetails("u", "someone", "x", List.of(), 0, true, "someone");
        ResponseEntity<?> res = service.createNewBot(
                new UsernamePasswordAuthenticationToken(someone, null, List.of()), relayPush(SID, "x"), "owner");
        assertEquals(HttpStatus.FORBIDDEN, res.getStatusCode());
    }

    /**
     * A bot's steam decides whose stored account token rides /bots/start, from
     * ANY user's credentials. A hand-made bot (POST /bots/new) naming somebody
     * else's Steam id would dial the relay on their token.
     */
    @Test
    void aHandMadeBotMustNameTheCallersOwnSteamAccount() throws Exception {
        UsrDetails someone = new UsrDetails("owner", "owner", "x", List.of(), 0, true, "owner");
        Authentication caller = new UsernamePasswordAuthenticationToken(someone, null, List.of());

        when(tokens.isOwnSteamAccount("owner", "76561198000000001")).thenReturn(false);
        assertEquals(HttpStatus.FORBIDDEN, service.createNewBot(caller, relayPush(SID, "x")).getStatusCode());
        assertTrue(stored.isEmpty());

        when(tokens.isOwnSteamAccount("owner", "76561198000000001")).thenReturn(true);
        assertEquals(HttpStatus.OK, service.createNewBot(caller, relayPush(SID, "x")).getStatusCode());
        assertEquals(1, stored.size());
    }

    /**
     * The old team-rule lookup asked Mongo for {ip: null, port: null}, which since
     * the relay is every relay bot of every user: a running bot on ANOTHER server
     * with the user in its team would have blocked this start.
     */
    @Test
    void theTeamRuleLooksUpTheRelayServerNotEveryAddresslessBot() throws Exception {
        service.createNewBot(serviceAccount(), relayPush(SID, "x"), "owner");

        verify(botRepository).findByServerId(SID);
        verify(botRepository, never()).findByIpAndPort(isNull(), isNull());
        verify(botRepository, never()).findByIp(isNull());
    }

    // ---- match order (section 9) --------------------------------------------

    @Test
    void theRelayIdMatchesFirst() throws Exception {
        RustPlusBot byAddr = bot("addr", null, "1.2.3.4", "28082", "Same");
        RustPlusBot bySid = bot("sid", SID, null, null, "Same");
        RustPlusBot push = relayPush(SID, "Same");
        push.setIp("1.2.3.4");
        push.setPort("28082");

        var match = RustPlusService.findPairingMatch(List.of(byAddr, bySid), push).orElseThrow();

        assertEquals("sid", match.bot().getId());
        assertEquals("serverId", match.by());
    }

    @Test
    void thenIpAndPort() throws Exception {
        RustPlusBot byAddr = bot("addr", null, "1.2.3.4", "28082", "Old name");
        RustPlusBot push = relayPush(SID, "New name");
        push.setIp("1.2.3.4");
        push.setPort("28082");

        var match = RustPlusService.findPairingMatch(List.of(byAddr), push).orElseThrow();

        assertEquals("addr", match.bot().getId());
        assertEquals("ip:port", match.by());
    }

    /** How a legacy bot learns its relay id: same name, push without an ip. */
    @Test
    void thenTheExactNameButOnlyWhenThePushHasNoIp() throws Exception {
        RustPlusBot legacy = bot("legacy", null, "1.2.3.4", "28082", "[EU] Facepunch 1");

        assertEquals("name", RustPlusService.findPairingMatch(List.of(legacy),
                relayPush(SID, "[EU] Facepunch 1")).orElseThrow().by());

        RustPlusBot withIp = relayPush(SID, "[EU] Facepunch 1");
        withIp.setIp("5.6.7.8");
        withIp.setPort("28082");
        assertTrue(RustPlusService.findPairingMatch(List.of(legacy), withIp).isEmpty(),
                "a push with an ip names its server exactly; a name is no better than that");
        assertTrue(RustPlusService.findPairingMatch(List.of(legacy), relayPush(SID, "[EU] Facepunch 2")).isEmpty());
    }

    /** A bot that already has ANOTHER relay id is another server sharing the display name. */
    @Test
    void aNameNeverTakesOverABotOfAnotherRelayServer() throws Exception {
        RustPlusBot other = bot("other", "another-relay-id", null, null, "Rusty Moose |Main|");

        assertTrue(RustPlusService.findPairingMatch(List.of(other), relayPush(SID, "Rusty Moose |Main|")).isEmpty());
    }

    /** The pre-fix backend's dead documents (no address at all) are adopted, not left holding a slot. */
    @Test
    void anAddresslessBotIsAdoptedLast() throws Exception {
        RustPlusBot dead = bot("dead", null, null, null, null);
        RustPlusBot unrelated = bot("legacy", null, "1.2.3.4", "28082", "Elsewhere");

        var match = RustPlusService.findPairingMatch(List.of(unrelated, dead), relayPush(SID, "x")).orElseThrow();

        assertEquals("dead", match.bot().getId());
        assertEquals("address-less", match.by());
    }

    @Test
    void aMatchedLegacyBotIsRefreshedAndLearnsItsRelayId() throws Exception {
        stored.add(bot("legacy", null, "1.2.3.4", "28082", "[EU] Facepunch 1"));

        ResponseEntity<?> res = service.createNewBot(serviceAccount(), relayPush(SID, "[EU] Facepunch 1"), "owner");

        assertEquals(HttpStatus.OK, res.getStatusCode());
        assertEquals(1, stored.size(), "a re-pair refreshes, it does not create");
        ArgumentCaptor<Update> update = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate, atLeastOnce()).updateFirst(any(Query.class), update.capture(), eq(RustPlusBot.class));
        Document set = (Document) update.getAllValues().get(0).getUpdateObject().get("$set");
        assertEquals(SID, set.get("serverId"));
        assertEquals("-123", set.get("token"));
        assertEquals("76561198000000001", set.get("steam"));
        assertFalse(set.containsKey("ip"), "the legacy address is kept, not overwritten");
        assertEquals(SID, startPayloadSent().get("serverId"));
    }

    // ---- FCM event routing (getIdByServerAndUserId) --------------------------

    @Test
    void routingMatchesTheRelayIdFirstThenTheAddress() {
        RustPlusBot relay = bot("relay", SID, null, null, "A");
        RustPlusBot legacy = bot("legacy", null, "1.2.3.4", "28082", "A");
        RustPlusBot otherServerSameHost = bot("other", "another-relay-id", "1.2.3.4", "28083", "B");

        assertEquals(List.of("relay", "legacy"), ids(RustPlusService.matchServer(
                List.of(legacy, otherServerSameHost, relay), SID, "1.2.3.4", "28082")));
        // port-less: the ip match must not pull in a bot of a different relay server
        assertEquals(List.of("relay", "legacy"), ids(RustPlusService.matchServer(
                List.of(legacy, otherServerSameHost, relay), SID, "1.2.3.4", null)));
        // relay id only: relay bots have no ip, which used to throw NPE here
        assertEquals(List.of("relay"), ids(RustPlusService.matchServer(
                List.of(legacy, relay), SID, null, null)));
        assertEquals(List.of("legacy"), ids(RustPlusService.matchServer(
                List.of(relay, legacy), null, "1.2.3.4", "28082")));
    }

    @Test
    void routingNeedsAServerIdOrAnIp() {
        ResponseEntity<?> res = service.getIdByServerIpAndUserId(serviceAccount(), null, "undefined", null, "owner");
        assertEquals(HttpStatus.BAD_REQUEST, res.getStatusCode());
    }

    @Test
    void routingByRelayIdResolvesTheRelayBot() {
        stored.add(bot("relay", SID, null, null, "A"));
        ResponseEntity<?> res = service.getIdByServerIpAndUserId(serviceAccount(), SID, null, null, "owner");
        assertEquals(HttpStatus.OK, res.getStatusCode());
        assertEquals("relay", res.getBody());
    }

    // ---- GET /bots/connections ------------------------------------------------

    @Test
    void connectionsAreNarrowedToTheCallersBots() throws Exception {
        var all = new ObjectMapper().readTree("""
                {"mine":{"state":"connected","route":"relay"},
                 "theirs":{"state":"relink_needed","route":"relay"}}
                """);
        Map<String, ?> out = RustPlusService.filterConnections(all, Set.of("mine"));
        assertEquals(Set.of("mine"), out.keySet());
        assertTrue(RustPlusService.filterConnections(null, Set.of("mine")).isEmpty());
    }

    private static List<String> ids(List<RustPlusBot> bots) {
        return bots.stream().map(RustPlusBot::getId).toList();
    }
}
