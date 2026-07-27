package nrck.rustplusBackend.observability;

import jakarta.servlet.http.HttpServletRequest;

/**
 * Who a request actually came from, resolved the one way that is safe here.
 *
 * <p>Extracted so the rate limiter and the audit log cannot disagree. They used
 * to be one implementation with one caller; the moment a second caller wants an
 * IP, a copied version is a copy that will drift — and an audit trail naming a
 * different address from the one the limiter counted is worse than no address at
 * all, because it looks authoritative.
 *
 * <p>Only headers a proxy <b>overwrites</b> are trusted, in order:
 * <ol>
 *   <li>{@code CF-Connecting-IP} — written by the Cloudflare edge, which strips
 *       any client-supplied copy. The production path.</li>
 *   <li>{@code X-Real-IP} — written by our nginx as {@code $remote_addr}, for
 *       direct LAN access with no edge involved.</li>
 *   <li>The <b>last</b> {@code X-Forwarded-For} hop, then {@code getRemoteAddr()}.
 *       Our nginx APPENDS with {@code $proxy_add_x_forwarded_for}, so the first
 *       hop is whatever the caller invented and the last is the peer the nearest
 *       trusted proxy really saw.</li>
 * </ol>
 *
 * <p>This holds only while nothing but the proxies can reach the backend port —
 * which is why the port binds to loopback and why the per-account lockout exists
 * alongside the per-IP one.
 */
public final class ClientIp {

    private ClientIp() {}

    public static String of(HttpServletRequest request) {
        String cloudflare = header(request, "CF-Connecting-IP");
        if (cloudflare != null) return cloudflare;

        String realIp = header(request, "X-Real-IP");
        if (realIp != null) return realIp;

        String forwarded = header(request, "X-Forwarded-For");
        if (forwarded != null) {
            String[] hops = forwarded.split(",");
            String last = hops[hops.length - 1].trim();
            if (!last.isEmpty()) return last;
        }
        return request.getRemoteAddr();
    }

    private static String header(HttpServletRequest request, String name) {
        String value = request.getHeader(name);
        return value == null || value.isBlank() ? null : value.trim();
    }
}
