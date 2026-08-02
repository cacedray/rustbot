package nrck.rustplusBackend.analytics;

/**
 * One thing a visitor did: a page view or a click, as it is written to the
 * JSONL file and read back by the summary.
 *
 * <p>Every field is sanitised at construction ({@link #of}) rather than at the
 * edges, because this record is built from a PUBLIC unauthenticated request
 * body. Two rules matter and both are about the file staying parseable and
 * bounded: no control characters (a newline in a path would forge a second
 * JSONL record — the one thing that turns a log into a lie), and a hard length
 * cap per field (a megabyte of "label" is a disk-fill, not a click).
 *
 * <p>{@code user} is never taken from the request body. It is resolved from the
 * bearer token server-side, so an anonymous visitor cannot claim to be someone.
 */
public record VisitEvent(
        long ts,
        String type,
        String path,
        String label,
        String ref,
        String sessionId,
        String ip,
        String user,
        String userAgent) {

    public static final String PAGEVIEW = "pageview";
    public static final String CLICK = "click";

    static final int MAX_PATH = 200;
    static final int MAX_LABEL = 80;
    static final int MAX_REF = 200;
    static final int MAX_SESSION = 40;
    static final int MAX_UA = 200;

    public static VisitEvent of(long ts, String type, String path, String label, String ref,
                                String sessionId, String ip, String user, String userAgent) {
        return new VisitEvent(
                ts,
                PAGEVIEW.equals(type) || CLICK.equals(type) ? type : null,
                clean(path, MAX_PATH),
                clean(label, MAX_LABEL),
                clean(ref, MAX_REF),
                clean(sessionId, MAX_SESSION),
                clean(ip, 64),
                clean(user, 64),
                clean(userAgent, MAX_UA));
    }

    /** A type this collector accepts. Anything else is dropped, not stored. */
    public boolean isValid() {
        return type != null && path != null && !path.isBlank();
    }

    public boolean isAnonymous() {
        return user == null || user.isBlank();
    }

    private static String clean(String value, int max) {
        if (value == null) return null;
        StringBuilder sb = new StringBuilder(Math.min(value.length(), max));
        boolean lastWasSpace = false;
        for (int i = 0; i < value.length() && sb.length() < max; i++) {
            char c = value.charAt(i);
            // Control characters become a SPACE rather than vanishing. \n and \r
            // have to go — one record is one line — but deleting them welds words
            // together ("Buy\nnow" reading as "Buynow"), and these labels are
            // meant to be read by a person a week later. Runs collapse so the
            // length cap is not spent on whitespace.
            char out = (c < 0x20 || c == 0x7f) ? ' ' : c;
            if (out == ' ') {
                if (lastWasSpace || sb.isEmpty()) continue;
                lastWasSpace = true;
            } else {
                lastWasSpace = false;
            }
            sb.append(out);
        }
        String out = sb.toString().trim();
        return out.isEmpty() ? null : out;
    }
}
