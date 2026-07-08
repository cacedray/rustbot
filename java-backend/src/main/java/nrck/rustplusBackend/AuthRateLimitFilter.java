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
 * The client IP prefers the first X-Forwarded-For hop (nginx sets it; the
 * backend port itself is not internet-exposed, so spoofing on the direct port
 * is not part of the threat model here).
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
        return !(path.startsWith("/auth/login") || path.startsWith("/auth/register"));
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
        String forwarded = request.getHeader("X-Forwarded-For");
        if (forwarded != null && !forwarded.isBlank()) {
            return forwarded.split(",")[0].trim();
        }
        return request.getRemoteAddr();
    }
}
