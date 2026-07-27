package nrck.rustplusBackend;

import nrck.rustplusBackend.service.SteamAuthService;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.http.server.ServletServerHttpRequest;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.security.core.userdetails.UserDetailsService;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

/**
 * The regression that hid every Steam user's bots: the handshake used to attach
 * the raw JWT SUBJECT as the session's "user" attribute. For Steam-linked
 * accounts the subject is the steamId, and every consumer of the attribute
 * (session map, webSocketUpdate's findByUsername, the dashboard access check)
 * speaks usernames — so a Steam account never received a bot-list push.
 */
class JwtHandshakeInterceptorTest {

    private static final String SECRET = "test-jwt-secret-0123456789-0123456789-ABCDEF";
    private static final String STEAM_ID = "76561198000000001";

    private JwtService jwtService;
    private UserDetailsService userDetailsService;
    private JwtHandshakeInterceptor interceptor;

    @BeforeEach
    void setUp() {
        jwtService = new JwtService(SECRET);
        userDetailsService = mock(UserDetailsService.class);
        // Real SteamAuthService with the production default origin policy —
        // the interceptor reuses it for the websocket Origin check.
        interceptor = new JwtHandshakeInterceptor(jwtService, userDetailsService,
                new SteamAuthService(
                        "^https?://(localhost|127\\.0\\.0\\.1|\\[::1]|10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}"
                                + "|192\\.168\\.\\d{1,3}\\.\\d{1,3}|172\\.(1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3}"
                                + "|[A-Za-z0-9-]+|rustbot\\.ccdray\\.com|home\\.example\\.net)(:\\d+)?$"));
    }

    private UsrDetails steamUser() {
        // principal = steamId (Steam-linked), human username = Nils2
        return new UsrDetails("id-1", "Nils2", "irrelevant", List.of(), 0, true, STEAM_ID);
    }

    private UsrDetails passwordUser() {
        return new UsrDetails("id-2", "Marlo", "irrelevant", List.of(), 0, true, "Marlo");
    }

    private Map<String, Object> handshake(String token) throws Exception {
        MockHttpServletRequest servletRequest = new MockHttpServletRequest();
        if (token != null) servletRequest.setParameter("token", token);
        return run(servletRequest);
    }

    /** Token offered the way the SPA now sends it: Sec-WebSocket-Protocol "bearer, <jwt>". */
    private Map<String, Object> handshakeViaSubprotocol(String token) throws Exception {
        MockHttpServletRequest servletRequest = new MockHttpServletRequest();
        servletRequest.addHeader("Sec-WebSocket-Protocol", "bearer, " + token);
        return run(servletRequest);
    }

    private Map<String, Object> run(MockHttpServletRequest servletRequest) throws Exception {
        Map<String, Object> attributes = new HashMap<>();
        boolean accepted = interceptor.beforeHandshake(
                new ServletServerHttpRequest(servletRequest), mock(ServerHttpResponse.class),
                null, attributes);
        attributes.put("__accepted", accepted);
        return attributes;
    }

    @Test
    void steamAccountSessionIsKeyedByUsernameNotSteamId() throws Exception {
        UsrDetails details = steamUser();
        when(userDetailsService.loadUserByUsername(STEAM_ID)).thenReturn(details);
        Map<String, Object> attrs = handshake(jwtService.generateToken(details));

        assertEquals(Boolean.TRUE, attrs.get("__accepted"));
        assertEquals("Nils2", attrs.get("user"));
    }

    @Test
    void passwordAccountStillKeyedByUsername() throws Exception {
        UsrDetails details = passwordUser();
        when(userDetailsService.loadUserByUsername("Marlo")).thenReturn(details);
        Map<String, Object> attrs = handshake(jwtService.generateToken(details));

        assertEquals(Boolean.TRUE, attrs.get("__accepted"));
        assertEquals("Marlo", attrs.get("user"));
    }

    @Test
    void tokenRidesTheSubprotocolHeader() throws Exception {
        UsrDetails details = steamUser();
        when(userDetailsService.loadUserByUsername(STEAM_ID)).thenReturn(details);
        Map<String, Object> attrs = handshakeViaSubprotocol(jwtService.generateToken(details));

        assertEquals(Boolean.TRUE, attrs.get("__accepted"));
        assertEquals("Nils2", attrs.get("user"));
    }

    @Test
    void garbageTokenRefusesHandshakeWithoutThrowing() throws Exception {
        Map<String, Object> attrs = handshake("not-a-jwt");
        assertEquals(Boolean.FALSE, attrs.get("__accepted"));
        assertNull(attrs.get("user"));
    }

    @Test
    void missingTokenRefusesHandshake() throws Exception {
        Map<String, Object> attrs = handshake(null);
        assertEquals(Boolean.FALSE, attrs.get("__accepted"));
    }

    @Test
    void foreignOriginRefusedEvenWithValidToken() throws Exception {
        UsrDetails details = steamUser();
        when(userDetailsService.loadUserByUsername(STEAM_ID)).thenReturn(details);
        MockHttpServletRequest servletRequest = new MockHttpServletRequest();
        servletRequest.setParameter("token", jwtService.generateToken(details));
        servletRequest.addHeader("Origin", "https://evil.example.com");
        Map<String, Object> attrs = run(servletRequest);

        assertEquals(Boolean.FALSE, attrs.get("__accepted"));
        assertNull(attrs.get("user"));
    }
}
