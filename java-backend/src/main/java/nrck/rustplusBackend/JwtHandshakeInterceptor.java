package nrck.rustplusBackend;

import jakarta.servlet.http.HttpServletRequest;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.http.server.ServletServerHttpRequest;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.stereotype.Component;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.server.HandshakeInterceptor;

import java.util.Map;

@Component
public class JwtHandshakeInterceptor implements HandshakeInterceptor {

    private static final Logger log = LoggerFactory.getLogger(JwtHandshakeInterceptor.class);

    private final JwtService jwtService;

    @Autowired
    private UserDetailsService userDetailsService;

    public JwtHandshakeInterceptor(JwtService jwtService) {
        this.jwtService = jwtService;
    }

    @Override
    public boolean beforeHandshake(ServerHttpRequest request, ServerHttpResponse response, WebSocketHandler wsHandler, Map<String, Object> attributes) throws Exception {
        String jwt = null;

        if (request instanceof ServletServerHttpRequest servletRequest) {
            HttpServletRequest req = servletRequest.getServletRequest();
            jwt = req.getParameter("token");
        }

        if (jwt == null) return false;

        // Both the parse and the user lookup used to sit OUTSIDE this try, so an
        // expired token (extractUsername throws) or an unknown user
        // (loadUserByUsername throws) failed the handshake with a 500 instead of a
        // clean refusal. Refusing the upgrade is the correct answer for all of
        // them; the client reconnects or re-authenticates.
        try {
            String username = jwtService.extractUsername(jwt);
            if (username == null) return false;

            UserDetails userDetails = userDetailsService.loadUserByUsername(username);
            if (jwtService.isTokenValid(jwt, userDetails)) {
                attributes.put("user", username); // attach to session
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
