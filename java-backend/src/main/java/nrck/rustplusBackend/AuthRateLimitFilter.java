package nrck.rustplusBackend;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import nrck.rustplusBackend.observability.ClientIp;
import nrck.rustplusBackend.observability.EventLog;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Brute-force brake for the credential endpoints: max {@value #MAX_PER_WINDOW}
 * requests per client IP per minute on /auth/login and the Steam sign-up
 * endpoints, answered with 429 beyond that. Fixed-window in-memory counters —
 * good enough for a
 * single backend instance; replace with something shared if the backend ever
 * scales out.
 *
 * <p>Resolving the client IP is the whole security of this filter, and it used
 * to be wrong: it read the FIRST X-Forwarded-For hop, but our nginx sets that
 * header with {@code $proxy_add_x_forwarded_for}, which APPENDS the real peer to
 * whatever the caller sent. So hop [0] was caller-supplied — rotating it per
 * request made the limit unreachable and left credential stuffing unthrottled.
 * The corrected resolution now lives in
 * {@link nrck.rustplusBackend.observability.ClientIp}, shared with the audit
 * events so the log and the limiter can never name different addresses.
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

    private final EventLog events;

    public AuthRateLimitFilter(EventLog events) {
        this.events = events;
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        String path = request.getServletPath();
        // Steam endpoints join the brake: /callback triggers an outbound
        // check_authentication POST per hit (amplification if hammered),
        // /register creates accounts (open sign-up, so the limiter is the only
        // brake on bulk creation), /link checks passwords.
        // /auth/steam/login is a cheap local redirect and stays unthrottled.
        return !(path.startsWith("/auth/login")
                || path.startsWith("/auth/steam/callback")
                || path.startsWith("/auth/steam/register")
                || path.startsWith("/auth/steam/link"));
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain filterChain)
            throws ServletException, IOException {
        long now = System.currentTimeMillis();
        String client = ClientIp.of(request);

        Window window = windows.compute(client, (k, existing) ->
                existing == null || now - existing.startMs() >= WINDOW_MS
                        ? new Window(now, new AtomicInteger(0))
                        : existing);

        if (window.count().incrementAndGet() > MAX_PER_WINDOW) {
            // Logged once per window, not per blocked request: past the limit the
            // attacker controls how many lines we write, and "flood the log until
            // the console ring holds nothing else" is a cheap way to erase the
            // evidence of what came before.
            if (window.count().get() == MAX_PER_WINDOW + 1) {
                events.event("auth.ratelimit.tripped")
                        .with("ip", client)
                        .with("path", request.getServletPath())
                        .warn();
            }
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

}
