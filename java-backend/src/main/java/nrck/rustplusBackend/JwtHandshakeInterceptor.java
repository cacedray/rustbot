package nrck.rustplusBackend;

import nrck.rustplusBackend.service.SteamAuthService;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.server.HandshakeInterceptor;

import java.util.List;
import java.util.Map;

@Component
public class JwtHandshakeInterceptor implements HandshakeInterceptor {

    private static final Logger log = LoggerFactory.getLogger(JwtHandshakeInterceptor.class);

    // Sec-WebSocket-Protocol carrier for the JWT: the browser WebSocket API
    // cannot set an Authorization header, and a ?token= query string lands in
    // nginx/Cloudflare access logs. The SPA offers ["bearer", "<jwt>"] as
    // subprotocols; we read the token from the header here and the handshake
    // handler answers "bearer" (see WebSocketConfig), which satisfies the
    // browser's "server picked one of mine" rule.
    public static final String TOKEN_SUBPROTOCOL_PREFIX = "bearer";

    /** Handshake attribute: the account's HUMAN username (see below for why not the subject). */
    public static final String USER_ATTRIBUTE = "user";

    /**
     * Handshake attribute: the account's {@code tokenVersion} at the moment this
     * socket was accepted. A websocket outlives the single credential check at
     * its handshake, so without this there is nothing left to compare a later
     * revocation against — the socket is the only thing in the system that holds
     * authority with no way to re-derive it.
     */
    public static final String TOKEN_VERSION_ATTRIBUTE = "tv";

    private final JwtService jwtService;
    private final UserDetailsService userDetailsService;
    private final SteamAuthService steamAuthService;

    public JwtHandshakeInterceptor(JwtService jwtService, UserDetailsService userDetailsService,
                                   SteamAuthService steamAuthService) {
        this.jwtService = jwtService;
        this.userDetailsService = userDetailsService;
        this.steamAuthService = steamAuthService;
    }

    @Override
    public boolean beforeHandshake(ServerHttpRequest request, ServerHttpResponse response, WebSocketHandler wsHandler, Map<String, Object> attributes) throws Exception {
        // Browsers always send Origin on websocket upgrades; refuse any page
        // origin outside the deployment's allowlist (same env-tunable policy as
        // the Steam login flow). This used to be setAllowedOrigins("*") — any
        // website could open an authenticated socket if it obtained a token.
        // A missing Origin means a non-browser client, which the token gates.
        String origin = request.getHeaders().getOrigin();
        if (origin != null && !steamAuthService.isAllowedOrigin(origin)) {
            log.debug("websocket handshake rejected: origin {} not allowed", origin);
            return false;
        }

        // The ONLY accepted carrier: Sec-WebSocket-Protocol "bearer, <jwt>".
        //
        // A ?token=<jwt> query parameter was accepted as a fallback while the SPA
        // was migrated onto the header. It is gone now, and the removal is the
        // point: a token in a query string is written verbatim into nginx's
        // access log, Cloudflare's edge log, and — since the console viewer
        // shipped — into a page an admin reads in a browser. Nothing else in the
        // repo sends it; the SPA has used the subprotocol since the carrier
        // landed, and a stale tab holding the old code is refused and reconnects.
        //
        // Header values may arrive as one comma-joined line or as repeated lines.
        String jwt = null;
        List<String> headerValues = request.getHeaders()
                .getOrDefault("Sec-WebSocket-Protocol", List.of());
        for (String value : headerValues) {
            for (String protocol : value.split(",")) {
                String candidate = protocol.trim();
                if (!candidate.isEmpty() && !TOKEN_SUBPROTOCOL_PREFIX.equals(candidate)) {
                    jwt = candidate;
                    break;
                }
            }
            if (jwt != null) break;
        }

        if (jwt == null) return false;

        // Both the parse and the user lookup used to sit OUTSIDE this try, so an
        // expired token (extractUsername throws) or an unknown user
        // (loadUserByUsername throws) failed the handshake with a 500 instead of a
        // clean refusal. Refusing the upgrade is the correct answer for all of
        // them; the client reconnects or re-authenticates.
        try {
            String principal = jwtService.extractUsername(jwt);
            if (principal == null) return false;

            UserDetails userDetails = userDetailsService.loadUserByUsername(principal);
            if (jwtService.isTokenValid(jwt, userDetails)) {
                // Attach the HUMAN username, never the raw JWT subject: for
                // Steam-linked accounts the subject is the steamId, and every
                // consumer of this attribute (the event handler's session map,
                // webSocketUpdate's findByUsername, the dashboard access check)
                // speaks usernames. Keying the session by steamId meant a Steam
                // user never received a single bot-list push.
                attributes.put(USER_ATTRIBUTE, userDetails.getUsername());
                // Snapshot the token version so the open socket stays revocable:
                // the periodic sweep compares this against the account's live
                // version and closes the socket when they diverge.
                if (userDetails instanceof UsrDetails details) {
                    attributes.put(TOKEN_VERSION_ATTRIBUTE, details.tokenVersion());
                }
                return true;
            }
        } catch (Exception e) {
            log.debug("websocket handshake rejected: {}", e.getMessage());
        }
        return false;
    }

    @Override
    public void afterHandshake(
            ServerHttpRequest request,
            ServerHttpResponse response,
            WebSocketHandler wsHandler,
            Exception exception)
    {}
}
