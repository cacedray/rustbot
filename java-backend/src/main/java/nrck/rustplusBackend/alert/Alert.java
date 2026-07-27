package nrck.rustplusBackend.alert;

import java.time.Instant;

/**
 * One thing that is wrong (or has stopped being wrong).
 *
 * @param key       stable identity for the condition, e.g. {@code node-bot.disconnected}
 *                  or {@code bot.down:abc123}. Two raises with the same key are the
 *                  same ongoing problem, not two problems — this is what stops a
 *                  condition that re-evaluates every 30 seconds from sending 2,880
 *                  messages a day.
 * @param severity  how loud this should be
 * @param title     one line a human reads on a phone screen
 * @param detail    the supporting facts; may be empty
 * @param at        when it was raised or resolved
 * @param resolved  true when this is the "it's better now" notice for a previous raise
 */
public record Alert(
        String key,
        Severity severity,
        String title,
        String detail,
        Instant at,
        boolean resolved
) {
    public enum Severity {
        /** Worth knowing, not worth waking up for. */
        INFO,
        /** Degraded: still working, but something is wrong or about to be. */
        WARNING,
        /** Users are affected right now, or data/security is at stake. */
        CRITICAL
    }

    /** Single-line form, used by the log sink and anywhere else that wants a string. */
    public String oneLine() {
        String prefix = resolved ? "RESOLVED" : severity.name();
        String body = "[" + prefix + "] " + key + " - " + title;
        return detail == null || detail.isBlank() ? body : body + " | " + detail;
    }
}
