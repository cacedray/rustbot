package nrck.rustplusBackend.service;

import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.RustPlusEventHandler;
import nrck.rustplusBackend.UsrDetails;
import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.ChatLogRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.web.client.HttpServerErrorException;
import org.springframework.web.client.ResourceAccessException;
import org.springframework.web.client.RestTemplate;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/** POST /bots/camera/ticket, docs/camera.md section 3. */
class CameraServiceTest {

    static final String SID = "6f2c3b5e-1111-4a4a-9b9b-0123456789ab";

    private BotRepository botRepository;
    private RestTemplate restTemplate;
    private RustPlusTokens tokens;
    private CameraService camera;

    @BeforeEach
    void setUp() {
        botRepository = mock(BotRepository.class);
        restTemplate = mock(RestTemplate.class);
        tokens = mock(RustPlusTokens.class);
        BackendConfig.BotConfig config = new BackendConfig.BotConfig("http://node", "ws://node/ws", "key");

        RustPlusBot bot = new RustPlusBot();
        bot.setId("bot1");
        bot.setOwnerId("owner");
        bot.setAllowedUsers(new ArrayList<>(List.of("mate")));
        bot.setServerId(SID);
        bot.setSteam("76561198000000001");
        bot.setToken("-123");
        bot.setName("[EU] Facepunch 1");
        when(botRepository.findById("bot1")).thenReturn(Optional.of(bot));
        when(botRepository.findById("nope")).thenReturn(Optional.empty());
        when(tokens.tokenFor(any())).thenReturn("account.token");

        RustPlusService rustPlus = new RustPlusService(config, restTemplate, botRepository, mock(UserRepository.class),
                mock(RustPlusEventHandler.class), mock(CacheService.class), mock(ChatLogRepository.class),
                mock(RestoreExecutor.class), mock(MongoTemplate.class), tokens);
        camera = new CameraService(config, restTemplate, rustPlus);
    }

    private static Authentication user(String id, String name, String... authorities) {
        List<SimpleGrantedAuthority> granted = java.util.Arrays.stream(authorities).map(SimpleGrantedAuthority::new).toList();
        UsrDetails details = new UsrDetails(id, name, "x", granted, 0, true, name);
        return new UsernamePasswordAuthenticationToken(details, null, granted);
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> ticketBodySent() {
        ArgumentCaptor<Object> body = ArgumentCaptor.forClass(Object.class);
        verify(restTemplate).postForObject(eq("http://node/camera/ticket"), body.capture(), eq(String.class));
        return (Map<String, Object>) body.getValue();
    }

    @Test
    void noAccessIs403AndNodeIsNotAsked() {
        ResponseEntity<String> res = camera.ticket(user("stranger", "stranger"), "bot1");
        assertEquals(HttpStatus.FORBIDDEN, res.getStatusCode());
        verifyNoInteractions(restTemplate);
    }

    @Test
    void anUnknownBotIsAlso403LikeTheDashboard() {
        ResponseEntity<String> res = camera.ticket(user("owner", "owner"), "nope");
        assertEquals(HttpStatus.FORBIDDEN, res.getStatusCode());
        verifyNoInteractions(restTemplate);
    }

    @Test
    void aTeammateGetsNodesTicketWithTheOwnersIdentity() {
        when(restTemplate.postForObject(eq("http://node/camera/ticket"), any(), eq(String.class)))
                .thenReturn("{\"ticket\":\"abc\",\"expiresInMs\":60000}");

        ResponseEntity<String> res = camera.ticket(user("mate", "mateName"), "bot1");

        assertEquals(HttpStatus.OK, res.getStatusCode());
        assertEquals("{\"ticket\":\"abc\",\"expiresInMs\":60000}", res.getBody());
        Map<String, Object> body = ticketBodySent();
        assertEquals(java.util.Set.of("botId", "user", "serverId", "steam", "token", "name", "authToken"), body.keySet());
        assertEquals("bot1", body.get("botId"));
        assertEquals("mateName", body.get("user"));
        assertEquals(SID, body.get("serverId"));
        assertEquals("76561198000000001", body.get("steam"));
        assertEquals("-123", body.get("token"));
        assertEquals("[EU] Facepunch 1", body.get("name"));
        assertEquals("account.token", body.get("authToken"));
    }

    @Test
    void anAdminPassesForAnyBot() {
        when(restTemplate.postForObject(anyString(), any(), eq(String.class))).thenReturn("{}");
        assertEquals(HttpStatus.OK, camera.ticket(user("root", "root", "admin"), "bot1").getStatusCode());
    }

    @Test
    void noAccountTokenIsAnExplicitNull() {
        when(tokens.tokenFor(any())).thenReturn(null);
        when(restTemplate.postForObject(anyString(), any(), eq(String.class))).thenReturn("{}");

        camera.ticket(user("owner", "owner"), "bot1");

        Map<String, Object> body = ticketBodySent();
        assertTrue(body.containsKey("authToken"));
        assertNull(body.get("authToken"));
    }

    @Test
    void aFailedTokenLookupIsAlsoAnExplicitNull() {
        when(tokens.tokenFor(any())).thenThrow(new RuntimeException("mongo timeout"));
        when(restTemplate.postForObject(anyString(), any(), eq(String.class))).thenReturn("{}");

        camera.ticket(user("owner", "owner"), "bot1");

        Map<String, Object> body = ticketBodySent();
        assertTrue(body.containsKey("authToken"));
        assertNull(body.get("authToken"));
    }

    @Test
    void nodeUnreachableIs502() {
        when(restTemplate.postForObject(anyString(), any(), eq(String.class)))
                .thenThrow(new ResourceAccessException("Connection refused"));

        ResponseEntity<String> res = camera.ticket(user("owner", "owner"), "bot1");

        assertEquals(HttpStatus.BAD_GATEWAY, res.getStatusCode());
        assertEquals("{\"error\":\"node-bot unreachable\"}", res.getBody());
    }

    @Test
    void aNodeErrorIsAlso502() {
        when(restTemplate.postForObject(anyString(), any(), eq(String.class)))
                .thenThrow(HttpServerErrorException.create(HttpStatus.INTERNAL_SERVER_ERROR, "boom",
                        new org.springframework.http.HttpHeaders(), new byte[0], null));

        assertEquals(HttpStatus.BAD_GATEWAY, camera.ticket(user("owner", "owner"), "bot1").getStatusCode());
    }
}
