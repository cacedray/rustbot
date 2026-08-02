package nrck.rustplusBackend.analytics;

import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

/**
 * The aggregation, over raw lines. The number this exists to produce is
 * "neverTriedLogin" — everything else is context for it.
 */
class VisitSummaryTest {

    private String line(String type, String path, String label, String ip, String user, long ts) {
        StringBuilder sb = new StringBuilder("{\"ts\":").append(ts)
                .append(",\"type\":\"").append(type).append("\"")
                .append(",\"path\":\"").append(path).append("\"")
                .append(",\"ip\":\"").append(ip).append("\"");
        if (label != null) sb.append(",\"label\":\"").append(label).append("\"");
        if (user != null) sb.append(",\"user\":\"").append(user).append("\"");
        return sb.append("}").toString();
    }

    // 2026-08-01T00:00:00Z. Verified rather than eyeballed: the per-day grouping
    // test asserts this exact date back out, so a wrong constant fails loudly.
    private static final long DAY1 = 1_785_542_400_000L;

    @Test
    @SuppressWarnings("unchecked")
    void countsVisitorsByAddressAndSplitsThemByLoginIntent() {
        Map<String, Object> out = VisitSummary.fold(List.of(
                // A visitor who looked at two pages and left.
                line("pageview", "/", null, "1.1.1.1", null, DAY1),
                line("pageview", "/features", null, "1.1.1.1", null, DAY1 + 1000),
                // One who reached the login page but never signed in.
                line("pageview", "/", null, "2.2.2.2", null, DAY1 + 2000),
                line("pageview", "/login", null, "2.2.2.2", null, DAY1 + 3000),
                // One who actually signed in.
                line("pageview", "/dashboard", null, "3.3.3.3", "nils", DAY1 + 4000)));

        assertEquals(3, out.get("visitors"));
        assertEquals(1, out.get("loggedIn"));
        assertEquals(2, out.get("anonymous"));
        // Only 1.1.1.1 never showed any intent to sign in.
        assertEquals(1, out.get("neverTriedLogin"));
        assertEquals(1, out.get("accounts"));
        assertEquals(5, out.get("pageviews"));
        assertEquals(0, out.get("clicks"));
    }

    @Test
    void clickingSomethingThatSaysLoginCountsAsIntentWithoutReachingThePage() {
        Map<String, Object> out = VisitSummary.fold(List.of(
                line("pageview", "/", null, "4.4.4.4", null, DAY1),
                line("click", "/", "Log in", "4.4.4.4", null, DAY1 + 500)));

        assertEquals(1, out.get("visitors"));
        assertEquals(0, out.get("neverTriedLogin"));
        assertEquals(1, out.get("clicks"));
    }

    @Test
    void loginIntentRecognisesTheFormsThatActuallyAppearOnTheSite() {
        assertTrue(VisitSummary.looksLikeLoginIntent("/login", null));
        assertTrue(VisitSummary.looksLikeLoginIntent("/login?next=/dashboard", null));
        assertTrue(VisitSummary.looksLikeLoginIntent("/", "Log in"));
        assertTrue(VisitSummary.looksLikeLoginIntent("/", "Sign in with Steam"));
        assertTrue(VisitSummary.looksLikeLoginIntent("/", "LOGIN"));
        assertFalse(VisitSummary.looksLikeLoginIntent("/", "Read the docs"));
        assertFalse(VisitSummary.looksLikeLoginIntent("/features", null));
        assertFalse(VisitSummary.looksLikeLoginIntent(null, null));
    }

    @Test
    @SuppressWarnings("unchecked")
    void ranksPagesAndClicksAndGroupsDaysInUtc() {
        long day2 = DAY1 + 24 * 60 * 60 * 1000L;
        Map<String, Object> out = VisitSummary.fold(List.of(
                line("pageview", "/", null, "1.1.1.1", null, DAY1),
                line("pageview", "/", null, "2.2.2.2", null, DAY1),
                line("pageview", "/docs", null, "1.1.1.1", null, DAY1),
                line("click", "/", "Get started", "1.1.1.1", null, DAY1),
                line("click", "/", "Get started", "2.2.2.2", null, day2),
                line("click", "/", "Docs", "2.2.2.2", null, day2)));

        List<Map<String, Object>> pages = (List<Map<String, Object>>) out.get("topPages");
        assertEquals("/", pages.get(0).get("name"));
        assertEquals(2, pages.get(0).get("count"));

        List<Map<String, Object>> clicks = (List<Map<String, Object>>) out.get("topClicks");
        assertEquals("Get started", clicks.get(0).get("name"));
        assertEquals(2, clicks.get(0).get("count"));

        List<Map<String, Object>> perDay = (List<Map<String, Object>>) out.get("perDay");
        assertEquals(2, perDay.size());
        assertEquals("2026-08-01", perDay.get(0).get("day"));
        assertEquals(2, perDay.get(0).get("visitors"));
    }

    /** A half-written last line is normal for a file being appended to live. */
    @Test
    void aTruncatedLineIsCountedAndSkippedRatherThanFatal() {
        Map<String, Object> out = VisitSummary.fold(List.of(
                line("pageview", "/", null, "1.1.1.1", null, DAY1),
                "{\"ts\":1754006400000,\"type\":\"pagev",
                ""));

        assertEquals(1, out.get("visitors"));
        assertEquals(1, out.get("malformedLines"));
    }
}
