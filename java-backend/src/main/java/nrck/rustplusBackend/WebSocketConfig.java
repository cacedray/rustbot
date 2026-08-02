package nrck.rustplusBackend;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.config.annotation.EnableWebSocket;
import org.springframework.web.socket.config.annotation.WebSocketConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;
import org.springframework.web.socket.server.support.DefaultHandshakeHandler;

import java.util.List;


@Configuration
@EnableWebSocket
public class WebSocketConfig implements WebSocketConfigurer {

    private final RustPlusEventHandler handler;

    private final JwtHandshakeInterceptor jwtHandshakeInterceptor;

    private final int sendTimeLimitMs;
    private final int sendBufferLimitBytes;

    public WebSocketConfig(RustPlusEventHandler handler, JwtHandshakeInterceptor jwtHandshakeInterceptor,
                           @Value("${ws.send-time-limit-ms:5000}") int sendTimeLimitMs,
                           @Value("${ws.send-buffer-limit-bytes:262144}") int sendBufferLimitBytes) {
        this.handler = handler;
        this.jwtHandshakeInterceptor = jwtHandshakeInterceptor;
        this.sendTimeLimitMs = sendTimeLimitMs;
        this.sendBufferLimitBytes = sendBufferLimitBytes;
    }

    @Override
    public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
        // The SPA offers ["bearer", "<jwt>"] as subprotocols (the browser API's
        // only header-shaped carrier for a token — see JwtHandshakeInterceptor).
        // A browser that offered subprotocols REQUIRES the server to pick one of
        // them or it closes the socket, so answer "bearer" whenever it appears.
        DefaultHandshakeHandler handshakeHandler = new DefaultHandshakeHandler() {
            @Override
            protected String selectProtocol(List<String> requestedProtocols, WebSocketHandler wsHandler) {
                return requestedProtocols.contains(JwtHandshakeInterceptor.TOKEN_SUBPROTOCOL_PREFIX)
                        ? JwtHandshakeInterceptor.TOKEN_SUBPROTOCOL_PREFIX
                        : null;
            }
        };

        // No setAllowedOrigins here on purpose: Spring's list is exact-match
        // only and cannot express "any LAN IP / any single-label host", which
        // are real deployment shapes for this app. The Origin check lives in
        // JwtHandshakeInterceptor instead, against the same env-tunable
        // allowlist the Steam login flow uses — this used to be "*" with no
        // check at all.
        // Every session reaches the handler wrapped (see SlowClientGuard): one
        // stalled client used to hold the shared fan-out thread for Tomcat's
        // full 20s blocking-write timeout, freezing the live view for every
        // other viewer of every other bot.
        registry.addHandler(new SlowClientGuard(handler, sendTimeLimitMs, sendBufferLimitBytes), "/ws")
                .addInterceptors(jwtHandshakeInterceptor)
                .setHandshakeHandler(handshakeHandler)
                .setAllowedOriginPatterns("*");
    }


}
