package nrck.rustplusBackend.analytics;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.*;

/**
 * Sanitising, which is the only thing standing between a public request body and
 * the log file.
 */
class VisitEventTest {

    private VisitEvent of(String type, String path, String label) {
        return VisitEvent.of(1L, type, path, label, null, "sid", "1.2.3.4", null, "ua");
    }

    @Test
    void onlyTheTwoKnownTypesSurvive() {
        assertTrue(of(VisitEvent.PAGEVIEW, "/", null).isValid());
        assertTrue(of(VisitEvent.CLICK, "/", null).isValid());
        assertFalse(of("exfiltrate", "/", null).isValid());
        assertFalse(of(null, "/", null).isValid());
        assertFalse(of(VisitEvent.PAGEVIEW, null, null).isValid(), "a path is required");
        assertFalse(of(VisitEvent.PAGEVIEW, "   ", null).isValid());
    }

    /**
     * Control characters become a space, not nothing: "Buy\nnow" must not read
     * as "Buynow" in the report a week later. Runs of them collapse to one.
     */
    @Test
    void controlCharactersBecomeSpacesSoOneEventStaysOneLine() {
        VisitEvent e = of(VisitEvent.CLICK, "/a\nb", "he\tllo\r\nworld");

        assertEquals("/a b", e.path());
        assertEquals("he llo world", e.label());
        assertFalse(e.label().contains("\n"));
        assertFalse(e.label().contains("\r"));
    }

    @Test
    void everyFieldIsLengthCapped() {
        String huge = "x".repeat(5000);
        VisitEvent e = VisitEvent.of(1L, VisitEvent.CLICK, huge, huge, huge, huge, "1.2.3.4", null, huge);

        assertEquals(VisitEvent.MAX_PATH, e.path().length());
        assertEquals(VisitEvent.MAX_LABEL, e.label().length());
        assertEquals(VisitEvent.MAX_REF, e.ref().length());
        assertEquals(VisitEvent.MAX_SESSION, e.sessionId().length());
        assertEquals(VisitEvent.MAX_UA, e.userAgent().length());
    }

    @Test
    void anEmptyValueBecomesNullRatherThanAnEmptyStringInTheFile() {
        VisitEvent e = VisitEvent.of(1L, VisitEvent.PAGEVIEW, "/", "   ", "", "", "1.2.3.4", "", "ua");

        assertNull(e.label());
        assertNull(e.ref());
        assertNull(e.sessionId());
        assertTrue(e.isAnonymous());
    }
}
