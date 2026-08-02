package nrck.rustplusBackend.analytics;

import nrck.rustplusBackend.observability.EventLog;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.test.util.ReflectionTestUtils;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;

/**
 * Writer and reader against each other.
 *
 * <p>{@link VisitLogTest} proves what gets written and {@link VisitSummaryTest}
 * proves what a given line folds into, but each mocks the other's shape. If
 * {@link VisitLog#toJson} ever renames a field, both of those keep passing while
 * the admin page silently reports zero. This is the test that fails instead.
 */
class VisitRoundTripTest {

    private static final long TS = 1_785_542_400_000L; // 2026-08-01T00:00:00Z

    private VisitCollector collectorAt(Path dir, int maxPerMinute) {
        VisitLog log = new VisitLog();
        ReflectionTestUtils.setField(log, "logDir", dir.toString());
        ReflectionTestUtils.setField(log, "retentionDays", 30);
        ReflectionTestUtils.setField(log, "maxMbPerDay", 32);
        return new VisitCollector(log, new EventLog(), maxPerMinute);
    }

    private VisitEvent event(String type, String path, String label, String ip, String user, String sid, long ts) {
        return VisitEvent.of(ts, type, path, label, null, sid, ip, user, "test-agent");
    }

    @Test
    void whatTheCollectorWritesIsWhatTheSummaryReads(@TempDir Path dir) throws Exception {
        VisitCollector collector = collectorAt(dir, 1000);

        collector.record(event("pageview", "/", null, "1.1.1.1", null, "s1", TS));
        collector.record(event("pageview", "/features", null, "1.1.1.1", null, "s1", TS + 1));
        collector.record(event("click", "/", "Log in", "2.2.2.2", null, "s2", TS + 2));
        collector.record(event("pageview", "/dashboard", null, "3.3.3.3", "nils", "s3", TS + 3));

        List<Path> files = List.of(dir.resolve("visits-2026-08-01.jsonl"));
        assertTrue(Files.exists(files.get(0)));
        Map<String, Object> summary = VisitSummary.ofFiles(files, 1024 * 1024);

        assertEquals(3, summary.get("visitors"));
        assertEquals(1, summary.get("loggedIn"));
        // 1.1.1.1 read two pages and never showed login intent.
        assertEquals(1, summary.get("neverTriedLogin"));
        assertEquals(3, summary.get("pageviews"));
        assertEquals(1, summary.get("clicks"));
        assertEquals(0, summary.get("malformedLines"),
                "every line the writer produced must parse back");
    }

    /**
     * The console gets ONE line per visiting session. A visitor clicking through
     * five pages is one arrival, and five lines for it is the noise this whole
     * change was meant to remove.
     */
    @Test
    void onlyTheFirstPageviewOfASessionIsAnnounced(@TempDir Path dir) {
        VisitCollector collector = collectorAt(dir, 1000);

        assertTrue(collector.record(event("pageview", "/", null, "1.1.1.1", null, "s1", TS)));
        assertTrue(collector.record(event("pageview", "/a", null, "1.1.1.1", null, "s1", TS + 1)));
        assertTrue(collector.record(event("pageview", "/b", null, "1.1.1.1", null, "s1", TS + 2)));

        // Nothing observable on the log line itself without a captured appender,
        // so assert the decision directly: the session is remembered after the
        // first view, a different session is its own arrival, and it is forgotten
        // once it ages out.
        assertFalse(collector.firstOfSession(
                event("pageview", "/c", null, "1.1.1.1", null, "s1", TS + 3)));
        assertTrue(collector.firstOfSession(
                event("pageview", "/", null, "9.9.9.9", null, "another-session", TS + 4)));
        assertTrue(collector.firstOfSession(
                event("pageview", "/c", null, "1.1.1.1", null, "s1",
                        TS + VisitCollector.SESSION_TTL_MS + 1)));
    }

    @Test
    void overTheRateLimitNothingReachesTheFile(@TempDir Path dir) throws Exception {
        VisitCollector collector = collectorAt(dir, 2);

        assertTrue(collector.record(event("pageview", "/", null, "5.5.5.5", null, "s1", TS)));
        assertTrue(collector.record(event("pageview", "/a", null, "5.5.5.5", null, "s1", TS + 1)));
        assertFalse(collector.record(event("pageview", "/b", null, "5.5.5.5", null, "s1", TS + 2)));

        assertEquals(2, Files.readAllLines(dir.resolve("visits-2026-08-01.jsonl")).size());
    }
}
