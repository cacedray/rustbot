package nrck.rustplusBackend;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Brute-force brake for the credential endpoints: max {@value #MAX_PER_WINDOW}
 * requests per client IP per minute on /auth/login and /auth/register, answered
 * with 429 beyond that. Fixed-window in-memory counters — good enough for a
 * single backend instance; replace with something shared if the backend ever
 * scales out.
 *
 * <p>Resolving the client IP is the whole security of this filter, and it used
 * to be wrong: it read the FIRST X-Forwarded-For hop, but our nginx sets that
 * header with {@code $proxy_add_x_forwarded_for}, which APPENDS the real peer to
 * whatever the caller sent. So hop [0] was caller-supplied — rotating it per
 * request made the limit unreachable and left credential stuffing unthrottled.
 *
 * <p>Only headers that a proxy OVERWRITES can be trusted, in this order:
 * <ol>
 *   <li>{@code CF-Connecting-IP} — written by the Cloudflare edge, which strips
 *       any client-supplied copy. This is the real browser IP for every request
 *       arriving through the tunnel (the production path).</li>
 *   <li>{@code X-Real-IP} — written by our nginx as {@code $remote_addr}. Covers
 *       direct LAN/localhost access, where no edge is involved.</li>
 *   <li>The LAST X-Forwarded-For hop, then {@code getRemoteAddr()} — the peer the
 *       nearest trusted proxy actually saw, never a caller-chosen value.</li>
 * </ol>
 *
 * <p>This holds only as long as nothing but the proxies can reach this port:
 * anyone able to talk to the backend or to nginx directly can still set
 * CF-Connecting-IP themselves. That is why the per-account lockout in
 * {@link nrck.rustplusBackend.service.LoginAttemptService} exists alongside it —
 * that one cannot be evaded by rotating any header.
 */
@Component
public class AuthRateLimitFilter extends OncePerRequestFilter {

    private static final int MAX_PER_WINDOW = 10;
    private static final long WINDOW_MS = 60_000;
    // Hard cap so a spray of spoofed IPs can't grow the map unbounded.
    private static final int MAX_TRACKED_CLIENTS = 10_000;

    private record Window(long startMs, AtomicInteger count) {}

    private final ConcurrentHashMap<String, Window> windows = new ConcurrentHashMap<>();

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        String path = request.getServletPath();
        // Steam endpoints join the brake: /callback triggers an outbound
        // check_authentication POST per hit (amplification if hammered),
        // /register spends invite-code guesses, /link checks passwords.
        // /auth/steam/login is a cheap local redirect and stays unthrottled.
        return !(path.startsWith("/auth/login")
                || path.startsWith("/auth/register")
                || path.startsWith("/auth/steam/callback")
                || path.startsWith("/auth/steam/register")
                || path.startsWith("/auth/steam/link"));
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain filterChain)
            throws ServletException, IOException {
        long now = System.currentTimeMillis();
        String client = clientIp(request);

        Window window = windows.compute(client, (k, existing) ->
                existing == null || now - existing.startMs() >= WINDOW_MS
                        ? new Window(now, new AtomicInteger(0))
                        : existing);

        if (window.count().incrementAndGet() > MAX_PER_WINDOW) {
            response.setStatus(429);
            response.setContentType("application/json");
            response.getWriter().write("{\"error\":\"too many attempts, try again in a minute\"}");
            return;
        }

        if (windows.size() > MAX_TRACKED_CLIENTS) {
            windows.entrySet().removeIf(e -> now - e.getValue().startMs() >= WINDOW_MS);
        }

        filterChain.doFilter(request, response);
    }

    private String clientIp(HttpServletRequest request) {
        String cloudflare = header(request, "CF-Connecting-IP");
        if (cloudflare != null) return cloudflare;

        String realIp = header(request, "X-Real-IP");
        if (realIp != null) return realIp;

        // Fall back to the last hop: with an appending proxy that is the peer it
        // saw, which is the closest thing to a trustworthy value left here.
        String forwarded = header(request, "X-Forwarded-For");
        if (forwarded != null) {
            String[] hops = forwarded.split(",");
            String last = hops[hops.length - 1].trim();
            if (!last.isEmpty()) return last;
        }
        return request.getRemoteAddr();
    }

    private String header(HttpServletRequest request, String name) {
        String value = request.getHeader(name);
        return value == null || value.isBlank() ? null : value.trim();
    }
}
