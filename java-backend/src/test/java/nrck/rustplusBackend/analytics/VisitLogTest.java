package nrck.rustplusBackend.analytics;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.test.util.ReflectionTestUtils;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;

/**
 * The file half of the visitor log. What matters here is that one event is one
 * line whatever a visitor puts in it, and that the two ceilings on a PUBLIC
 * append-only endpoint actually hold.
 */
class VisitLogTest {

    private VisitLog logAt(Path dir, int retentionDays, int maxMb) {
        VisitLog log = new VisitLog();
        ReflectionTestUtils.setField(log, "logDir", dir == null ? "" : dir.toString());
        ReflectionTestUtils.setField(log, "retentionDays", retentionDays);
        ReflectionTestUtils.setField(log, "maxMbPerDay", maxMb);
        return log;
    }

    private VisitEvent event(String path, String label) {
        return VisitEvent.of(1_754_000_000_000L, VisitEvent.PAGEVIEW, path, label, null,
                "sid-1", "1.2.3.4", null, "Mozilla/5.0");
    }

    @Test
    void unsetDirectoryMeansCollectionIsOffRatherThanBroken(@TempDir Path dir) {
        VisitLog log = logAt(null, 30, 32);

        assertFalse(log.enabled());
        assertDoesNotThrow(() -> log.append(event("/", null)));
        assertEquals(List.of(), log.recentFiles(7));
        assertEquals(0, log.prune());
    }

    @Test
    void oneEventIsOneLineInTodaysFile(@TempDir Path dir) throws Exception {
        VisitLog log = logAt(dir, 30, 32);

        log.append(event("/", null));
        log.append(event("/login", null));

        Path file = log.fileFor(1_754_000_000_000L);
        List<String> lines = Files.readAllLines(file);
        assertEquals(2, lines.size());
        assertTrue(lines.get(0).contains("\"path\":\"/\""));
        assertTrue(lines.get(1).contains("\"path\":\"/login\""));
        assertTrue(file.getFileName().toString().startsWith("visits-"));
    }

    /**
     * The whole reason every field is stripped: a newline in a visitor-supplied
     * label would end the record early and start a forged one. One event has to
     * stay one line no matter what arrives.
     */
    /**
     * The forged content still appears — inside the label, JSON-escaped, which
     * is exactly where it should be. What must NOT happen is a second record:
     * one event stays one line, and the ip stays the one the server stamped.
     */
    @Test
    void aNewlineInVisitorInputCannotForgeASecondRecord(@TempDir Path dir) throws Exception {
        VisitLog log = logAt(dir, 30, 32);

        log.append(event("/", "Buy\n{\"type\":\"pageview\",\"ip\":\"9.9.9.9\"}"));

        List<String> lines = Files.readAllLines(log.fileFor(1_754_000_000_000L));
        assertEquals(1, lines.size(), "a newline must not start a second record");
        com.fasterxml.jackson.databind.JsonNode parsed =
                new com.fasterxml.jackson.databind.ObjectMapper().readTree(lines.get(0));
        assertEquals("1.2.3.4", parsed.get("ip").asText());
        assertEquals("/", parsed.get("path").asText());
        assertTrue(parsed.get("label").asText().contains("9.9.9.9"),
                "the attempt is kept verbatim in the field it arrived in");
    }

    @Test
    void theDailyByteCapStopsTheFileGrowing(@TempDir Path dir) throws Exception {
        VisitLog log = logAt(dir, 30, 0); // 0 MB: anything already on disk is over

        log.append(event("/", null));
        log.append(event("/again", null));
        log.append(event("/and-again", null));

        // The first write creates the file (nothing on disk yet, so nothing to be
        // over); every write after that finds a file at or past the cap.
        assertEquals(1, Files.readAllLines(log.fileFor(1_754_000_000_000L)).size());
    }

    @Test
    void pruneDropsOnlyFilesPastRetention(@TempDir Path dir) throws Exception {
        VisitLog log = logAt(dir, 7, 32);
        LocalDate today = LocalDate.now(ZoneOffset.UTC);
        Path fresh = dir.resolve("visits-" + today.minusDays(2) + ".jsonl");
        Path old = dir.resolve("visits-" + today.minusDays(40) + ".jsonl");
        Path foreign = dir.resolve("notes.txt");
        Files.writeString(fresh, "{}\n");
        Files.writeString(old, "{}\n");
        Files.writeString(foreign, "leave me alone");

        assertEquals(1, log.prune());

        assertTrue(Files.exists(fresh));
        assertFalse(Files.exists(old));
        assertTrue(Files.exists(foreign), "prune must only ever touch its own day files");
    }

    @Test
    void recentFilesAreNewestFirstAndBounded(@TempDir Path dir) throws Exception {
        VisitLog log = logAt(dir, 30, 32);
        for (int day = 1; day <= 5; day++) {
            Files.writeString(dir.resolve("visits-2026-08-0" + day + ".jsonl"), "{}\n");
        }

        List<Path> files = log.recentFiles(3);

        assertEquals(3, files.size());
        assertEquals("visits-2026-08-05.jsonl", files.get(0).getFileName().toString());
        assertEquals("visits-2026-08-03.jsonl", files.get(2).getFileName().toString());
    }
}
