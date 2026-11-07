package nrck.rustplusBackend.errordispatch;

import nrck.rustplusBackend.JwtAuthFilter;
import nrck.rustplusBackend.JwtService;
import nrck.rustplusBackend.SecurityConfig;
import nrck.rustplusBackend.UsrDetails;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.autoconfigure.data.mongo.MongoDataAutoConfiguration;
import org.springframework.boot.autoconfigure.data.mongo.MongoRepositoriesAutoConfiguration;
import org.springframework.boot.autoconfigure.mongo.MongoAutoConfiguration;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.client.TestRestTemplate;
import org.springframework.context.annotation.Import;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.when;

/**
 * The live 403 of 2026-11-06, as a test: an authenticated request whose handler
 * throws must come back as the 500 it is, not as 403.
 *
 * <p>Spring Boot renders a failure by dispatching to {@code /error}, and that
 * ERROR dispatch runs the security chain again. The JWT filter does not run on
 * error dispatches and the stateless context is not carried over, so before
 * SecurityConfig permitted the dispatch type, {@code /error} was judged
 * anonymous and refused: every unhandled exception (and every MVC-level
 * 400/404) reached the caller as 403. node-bot reads 401/403 as "the backend
 * rejected my token" and logs in again, so a relay-only pairing push that made
 * the backend throw looked like an auth problem in node-bot's log, twice.
 *
 * <p>A real servlet container on purpose: MockMvc does not perform the error
 * dispatch, so it cannot see this bug. Mongo is not needed and not started.
 */
@SpringBootTest(classes = ErrorDispatchSecurityTest.App.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class ErrorDispatchSecurityTest {

    @SpringBootConfiguration
    @EnableAutoConfiguration(exclude = {MongoAutoConfiguration.class, MongoDataAutoConfiguration.class,
            MongoRepositoriesAutoConfiguration.class})
    @Import({SecurityConfig.class, JwtAuthFilter.class, ErrorDispatchSecurityTest.Endpoints.class})
    static class App {
    }

    @RestController
    static class Endpoints {
        @GetMapping("/bots/boom")
        String boom() {
            throw new IllegalStateException("node-bot refused the start");
        }

        @GetMapping("/bots/needsParam")
        String needsParam(@RequestParam String serverIp) {
            return serverIp;
        }

        /** Stands in for SystemController's route; what is under test is the matcher in front of it. */
        @PostMapping("/system/authTokenRejected")
        String authTokenRejected() {
            return "{\"marked\":0}";
        }
    }

    @MockitoBean
    JwtService jwtService;

    @MockitoBean
    UserDetailsService userDetailsService;

    @Autowired
    TestRestTemplate rest;

    @BeforeEach
    void serviceAccountToken() {
        UsrDetails server = new UsrDetails("svc", "server", "x", List.of(), 0, true, "server");
        when(jwtService.extractUsername("t")).thenReturn("server");
        when(userDetailsService.loadUserByUsername("server")).thenReturn(server);
        when(jwtService.isTokenValid(eq("t"), any())).thenReturn(true);
        UsrDetails withService = new UsrDetails("svc", "node", "x",
                List.of(new org.springframework.security.core.authority.SimpleGrantedAuthority(
                        nrck.rustplusBackend.Authorities.SERVICE)), 0, true, "node");
        when(jwtService.extractUsername("svc")).thenReturn("node");
        when(userDetailsService.loadUserByUsername("node")).thenReturn(withService);
        when(jwtService.isTokenValid(eq("svc"), any())).thenReturn(true);
    }

    private ResponseEntity<String> get(String path, boolean authenticated) {
        HttpHeaders headers = new HttpHeaders();
        if (authenticated) headers.setBearerAuth("t");
        return rest.exchange(path, HttpMethod.GET, new HttpEntity<>(headers), String.class);
    }

    @Test
    void anExceptionIsA500NotA403() {
        assertEquals(500, get("/bots/boom", true).getStatusCode().value());
    }

    @Test
    void aMissingParameterIsA400NotA403() {
        assertEquals(400, get("/bots/needsParam", true).getStatusCode().value());
    }

    /**
     * The relay-refusal report marks credentials refused, which silences their
     * bots: the node-bot service authority only, not any logged-in session.
     */
    @Test
    void theAuthTokenRejectedReportIsServiceAuthorityOnly() {
        HttpHeaders user = new HttpHeaders();
        user.setBearerAuth("t");
        assertEquals(403, rest.exchange("/system/authTokenRejected", HttpMethod.POST,
                new HttpEntity<>("{}", user), String.class).getStatusCode().value());
        HttpHeaders node = new HttpHeaders();
        node.setBearerAuth("svc");
        assertEquals(200, rest.exchange("/system/authTokenRejected", HttpMethod.POST,
                new HttpEntity<>("{}", node), String.class).getStatusCode().value());
    }

    /** Permitting the error dispatch must not open anything to anonymous callers. */
    @Test
    void anonymousCallersAreStillRefused() {
        assertEquals(403, get("/bots/boom", false).getStatusCode().value());
        assertEquals(403, get("/error", false).getStatusCode().value());
    }
}
