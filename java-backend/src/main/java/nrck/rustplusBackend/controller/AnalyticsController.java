package nrck.rustplusBackend.controller;

import jakarta.servlet.http.HttpServletRequest;
import nrck.rustplusBackend.analytics.VisitCollector;
import nrck.rustplusBackend.analytics.VisitEvent;
import nrck.rustplusBackend.observability.ClientIp;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * The one public, unauthenticated write in this application.
 *
 * <p>It exists because the question "how many people look at the site and never
 * try to sign in" cannot be answered from anything that requires signing in.
 * nginx's access log sees requests, but an SPA route change is not a request, so
 * the log cannot tell a visitor who read three pages from one who bounced.
 *
 * <p>Everything that makes it safe to expose is deliberate:
 * <ul>
 *   <li>It only ever appends to a size-capped file. No database, no fan-out, no
 *       read path for the caller.</li>
 *   <li>The IP and the username are resolved SERVER-side. Nothing identifying
 *       comes out of the request body, so a beacon cannot claim to be someone
 *       else, and the {@code user} field is trustworthy in a way client-reported
 *       analytics never is.</li>
 *   <li>Per-IP rate limit, and every field is length-capped and stripped of
 *       control characters before it reaches the file.</li>
 *   <li>It answers <b>204 always</b>. A beacon has nothing to do with an error,
 *       and distinguishing "recorded" from "rate limited" only helps someone
 *       calibrate around the limit.</li>
 * </ul>
 */
@RestController
@RequestMapping("/analytics")
public class AnalyticsController {

    private final VisitCollector collector;

    public AnalyticsController(VisitCollector collector) {
        this.collector = collector;
    }

    /** What the browser sends. Nothing here is trusted beyond its shape. */
    public record Beacon(String type, String path, String label, String ref, String sid) {}

    @PostMapping("/collect")
    public ResponseEntity<Void> collect(@RequestBody(required = false) Beacon beacon,
                                        Authentication authentication,
                                        HttpServletRequest request) {
        if (beacon != null && collector.enabled()) {
            collector.record(VisitEvent.of(
                    System.currentTimeMillis(),
                    beacon.type(),
                    beacon.path(),
                    beacon.label(),
                    beacon.ref(),
                    beacon.sid(),
                    ClientIp.of(request),
                    authentication == null ? null : authentication.getName(),
                    request.getHeader("User-Agent")));
        }
        return ResponseEntity.status(HttpStatus.NO_CONTENT).build();
    }
}
