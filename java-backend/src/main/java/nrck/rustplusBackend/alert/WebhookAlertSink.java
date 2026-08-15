package nrck.rustplusBackend.alert;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;

/**
 * Posts alerts to an HTTP endpoint — <b>dormant until one is configured</b>.
 *
 * <p>This is the "how do you actually want to be told" slot, deliberately left
 * empty. Set {@code ALERT_WEBHOOK_URL} and it starts working; leave it unset and
 * {@link #enabled()} is false, the router never calls it, and the only thing
 * that changes at startup is one line saying alerting is log-only.
 *
 * <p>A generic webhook rather than a Discord client (or SMTP, or a paging
 * service) because it is the one shape that fits nearly everything without a
 * dependency, an account, or a decision that is expensive to reverse:
 *
 * <table border="1">
 *   <caption>Known-working destinations</caption>
 *   <tr><th>Destination</th><th>Format</th><th>Notes</th></tr>
 *   <tr><td>Discord channel webhook</td><td>{@code json}</td>
 *       <td>reads the {@code content} field. Channel URL ends {@code /api/webhooks/...}</td></tr>
 *   <tr><td>Slack / Mattermost</td><td>{@code json}</td><td>reads {@code text}</td></tr>
 *   <tr><td>ntfy.sh (phone push)</td><td>{@code text}</td>
 *       <td>topic URL, body is the message. Free, no account needed.</td></tr>
 *   <tr><td>Anything self-written</td><td>{@code json}</td>
 *       <td>gets every field separately: key, severity, title, detail, resolved</td></tr>
 * </table>
 *
 * <p>Deliberately NOT here: email. Self-hosted SMTP to a real inbox is a
 * deliverability project, and the transactional-email providers all want a
 * domain and a signup — which is a decision, not a default.
 *
 * <p><b>The alerting channel must not depend on the thing it monitors.</b> If
 * this ever points at something running on the same box, a power cut takes out
 * the alert and the alerting together, and the silence reads as "all fine".
 */
@Component
public class WebhookAlertSink implements AlertSink {

    private static final Logger log = LoggerFactory.getLogger(WebhookAlertSink.class);

    @Value("${alert.webhook.url:}")
    private String url;

    /** {@code json} (default) or {@code text}. */
    @Value("${alert.webhook.format:json}")
    private String format;

    /** Only send at or above this severity. INFO would be chatty on a phone. */
    @Value("${alert.webhook.min-severity:WARNING}")
    private String minSeverity;

    /**
     * Discord snowflakes to {@code @mention} on impactful raises. Empty = never
     * mention (the default, so a mis-set webhook cannot ping a random person).
     * Comma or whitespace separated.
     */
    @Value("${alert.webhook.ping-user-ids:}")
    private String pingUserIdsRaw;

    private final HttpClient http = HttpClient.newBuilder()
            // Short: a notification that takes 10s to send is one the router's
            // single delivery thread is stuck on while the next alert queues.
            .connectTimeout(Duration.ofSeconds(5))
            .build();

    @Override
    public String name() {
        return "webhook";
    }

    @Override
    public boolean enabled() {
        return url != null && !url.isBlank();
    }

    @Override
    public void deliver(Alert alert) throws Exception {
        if (!enabled()) return;

        // A resolution always goes out if its raise did, regardless of severity
        // floor — "it's fixed" is exactly the message you want on the phone.
        if (!alert.resolved() && alert.severity().ordinal() < floor().ordinal()) return;

        HttpRequest.Builder request = HttpRequest.newBuilder(URI.create(url))
                .timeout(Duration.ofSeconds(10));

        if ("text".equalsIgnoreCase(format)) {
            request.header("Content-Type", "text/plain; charset=utf-8")
                    .header("Title", alert.resolved() ? "Resolved: " + alert.key() : alert.key())
                    .POST(HttpRequest.BodyPublishers.ofString(alert.oneLine()));
        } else {
            request.header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(json(alert, parseUserIds(pingUserIdsRaw))));
        }

        HttpResponse<String> response =
                http.send(request.build(), HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() >= 300) {
            // Thrown so the router logs it once with the sink name. Do NOT raise
            // an alert about a failing alert channel from inside the channel.
            throw new IllegalStateException(
                    "webhook answered HTTP " + response.statusCode() + ": "
                            + truncate(response.body()));
        }
    }

    private Alert.Severity floor() {
        try {
            return Alert.Severity.valueOf(minSeverity.trim().toUpperCase());
        } catch (Exception e) {
            return Alert.Severity.WARNING;
        }
    }

    /**
     * Hand-rolled rather than pulling in a mapper: the payload is five known
     * fields and the escaping needed is exactly the JSON string rules. The
     * message text can contain a username, so escaping is not optional.
     *
     * <p>Impactful raises (CRITICAL, or the BM gateway going dark) prefix Discord
     * {@code <@id>} mentions so the phone actually buzzes. Resolves and the
     * noisy WARNING cases (a few bots down over a game-server restart) stay quiet.
     */
    static String json(Alert alert, List<String> pingUserIds) {
        boolean ping = shouldPing(alert, pingUserIds);
        String line = ping ? mentionPrefix(pingUserIds) + " " + alert.oneLine() : alert.oneLine();
        StringBuilder sb = new StringBuilder(line.length() + 160);
        sb.append('{')
                .append("\"content\":\"").append(esc(line)).append("\",")
                .append("\"text\":\"").append(esc(line)).append("\",")
                .append("\"key\":\"").append(esc(alert.key())).append("\",")
                .append("\"severity\":\"").append(alert.resolved() ? "RESOLVED" : alert.severity().name()).append("\",")
                .append("\"title\":\"").append(esc(alert.title())).append("\",")
                .append("\"detail\":\"").append(esc(alert.detail() == null ? "" : alert.detail())).append("\",")
                .append("\"resolved\":").append(alert.resolved()).append(',')
                .append("\"at\":\"").append(alert.at()).append('"');
        if (ping) {
            sb.append(",\"allowed_mentions\":{\"users\":[");
            for (int i = 0; i < pingUserIds.size(); i++) {
                if (i > 0) sb.append(',');
                sb.append('"').append(esc(pingUserIds.get(i))).append('"');
            }
            sb.append("]}");
        }
        sb.append('}');
        return sb.toString();
    }

    /** Package-visible so the tests can pin the paging rules without HTTP. */
    static boolean shouldPing(Alert alert, List<String> pingUserIds) {
        if (pingUserIds == null || pingUserIds.isEmpty()) return false;
        if (alert.resolved()) return false;
        if (alert.severity() == Alert.Severity.CRITICAL) return true;
        String key = alert.key();
        return "bm-gateway.unreachable".equals(key) || "bm-gateway.breaker-open".equals(key);
    }

    static List<String> parseUserIds(String raw) {
        if (raw == null || raw.isBlank()) return List.of();
        ArrayList<String> ids = new ArrayList<>();
        for (String part : raw.split("[,\\s]+")) {
            if (part.isEmpty()) continue;
            boolean digits = true;
            for (int i = 0; i < part.length(); i++) {
                if (!Character.isDigit(part.charAt(i))) {
                    digits = false;
                    break;
                }
            }
            if (digits) ids.add(part);
        }
        return List.copyOf(ids);
    }

    static String mentionPrefix(List<String> userIds) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < userIds.size(); i++) {
            if (i > 0) sb.append(' ');
            sb.append("<@").append(userIds.get(i)).append('>');
        }
        return sb.toString();
    }

    static String esc(String s) {
        StringBuilder sb = new StringBuilder(s.length() + 16);
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else sb.append(c);
                }
            }
        }
        return sb.toString();
    }

    private static String truncate(String s) {
        if (s == null) return "";
        return s.length() <= 200 ? s : s.substring(0, 200) + "…";
    }
}
