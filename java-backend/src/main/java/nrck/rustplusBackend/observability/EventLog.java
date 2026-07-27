package nrck.rustplusBackend.observability;

import nrck.rustplusBackend.alert.AlertRouter;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * One shape for the events worth watching, so they can be found, counted and
 * alerted on without anyone having to know which class happened to log them.
 *
 * <p>Written as {@code event=<name> key=value key=value} on a dedicated logger
 * ({@code rustbot.events}), which means three things at once:
 *
 * <ul>
 *   <li>a human can <b>grep</b> for {@code event=auth.login.failed} instead of
 *       guessing at the wording someone used in a sentence;</li>
 *   <li>a log shipper can parse it later without the format being invented then;</li>
 *   <li>the logger name is separable, so these can be routed somewhere other
 *       than the general console when there is somewhere to route them to.</li>
 * </ul>
 *
 * <p><b>Why this exists at all.</b> Before it, the entire authentication path
 * logged <i>nothing</i>: a failed login, a lockout engaging, an invite code being
 * spent, an admin disabling an account — none of it left a trace. That is
 * survivable while the users are five friends and unacceptable the moment
 * strangers can reach the login form, because the first question during any
 * incident is "when did this start and how often is it happening", and with no
 * events the honest answer is "no idea".
 *
 * <h2>Values are hostile input</h2>
 * Usernames, Steam persona names and server names all end up in these lines and
 * all come from outside. Two rules are enforced here rather than remembered at
 * each call site:
 *
 * <ul>
 *   <li><b>No line forging.</b> CR/LF (and their unicode friends) are replaced,
 *       so a display name containing a newline cannot inject a second, fake log
 *       entry — which would otherwise be an easy way to fabricate an audit trail
 *       that a human reads and believes.</li>
 *   <li><b>Bounded length.</b> Values are truncated. The console viewer keeps a
 *       fixed number of lines, so one 100 KB value is a way to push every real
 *       line out of the buffer.</li>
 * </ul>
 *
 * <p>And a key whose name looks like a secret is refused outright. It is a
 * blunt instrument, but the failure mode it prevents — a token landing in a log
 * that is rendered in a browser panel — is exactly the one that was just cleaned
 * out of the nginx access log.
 */
@Component
public class EventLog {

    private static final Logger log = LoggerFactory.getLogger("rustbot.events");

    /** Long enough for a server name or a stack summary, short enough to be safe. */
    static final int MAX_VALUE_LENGTH = 200;

    private static final String[] SECRET_KEY_MARKERS = {
            "password", "secret", "token", "credential", "jwt", "sig", "cookie", "authorization"
    };

    private final AlertRouter alertRouter;

    // AlertRouter is optional so EventLog stays usable in a unit test that has no
    // interest in alerting. Spring injects it in the running application.
    @Autowired(required = false)
    public EventLog(AlertRouter alertRouter) {
        this.alertRouter = alertRouter;
    }

    public EventLog() {
        this(null);
    }

    public Event event(String name) {
        return new Event(name);
    }

    /**
     * One event under construction. Deliberately not a record: the call sites read
     * far better as {@code events.event("auth.login.failed").with("user", u).warn()}
     * than as a constructor with five nulls in it.
     */
    public final class Event {
        private final String name;
        private final Map<String, String> fields = new LinkedHashMap<>();

        private Event(String name) {
            this.name = name;
        }

        public Event with(String key, Object value) {
            if (key == null || value == null) return this;
            String lower = key.toLowerCase();
            for (String marker : SECRET_KEY_MARKERS) {
                if (lower.contains(marker)) {
                    // Refuse rather than redact: a redacted field still tells the
                    // next person that putting secrets here is a thing we do.
                    throw new IllegalArgumentException(
                            "refusing to log field '" + key + "' - it looks like a secret");
                }
            }
            fields.put(key, sanitize(String.valueOf(value)));
            return this;
        }

        /** Routine, expected, worth having a record of. */
        public void info() {
            log.info(render());
        }

        /** Something a human might want to look into, eventually. */
        public void warn() {
            log.warn(render());
        }

        /** Something is broken now. */
        public void error() {
            log.error(render());
        }

        /**
         * Log it AND raise an alert under {@code alertKey}. The two travel
         * together on purpose: an alert nobody can find the log line for is a
         * dead end, and a log line for something urgent that raises no alert is
         * how the two-day FCM outage happened.
         */
        public void alert(String alertKey, nrck.rustplusBackend.alert.Alert.Severity severity,
                          String title) {
            if (severity == nrck.rustplusBackend.alert.Alert.Severity.CRITICAL) {
                log.error(render());
            } else {
                log.warn(render());
            }
            if (alertRouter != null) {
                alertRouter.raise(alertKey, severity, title, render());
            }
        }

        String render() {
            StringBuilder sb = new StringBuilder("event=").append(name);
            for (Map.Entry<String, String> e : fields.entrySet()) {
                sb.append(' ').append(e.getKey()).append('=').append(quoteIfNeeded(e.getValue()));
            }
            return sb.toString();
        }
    }

    /**
     * Strip anything that could end or fake a log line, and cap the length.
     * Truncation is marked, because a silently shortened value in an audit trail
     * is worse than an obviously shortened one.
     */
    static String sanitize(String raw) {
        String cleaned = raw.replaceAll("[\\r\\n\\u0085\\u2028\\u2029]", "⏎"); // ⏎
        // Other control characters become '.', so a terminal reading the log
        // cannot be driven by an escape sequence in a username.
        cleaned = cleaned.replaceAll("[\\p{Cntrl}]", ".");
        if (cleaned.length() > MAX_VALUE_LENGTH) {
            cleaned = cleaned.substring(0, MAX_VALUE_LENGTH) + "…(truncated)";
        }
        return cleaned;
    }

    static String quoteIfNeeded(String value) {
        if (value.isEmpty()) return "\"\"";
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c == ' ' || c == '"' || c == '=') {
                return '"' + value.replace("\"", "'") + '"';
            }
        }
        return value;
    }
}
