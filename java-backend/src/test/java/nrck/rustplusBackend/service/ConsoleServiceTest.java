package nrck.rustplusBackend.service;

import nrck.rustplusBackend.BackendConfig;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.client.RestTemplate;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * The web console's counts must describe the SAME trimmed window as the lines
 * it returns. They used to be tallied over the whole 256KB disk tail before
 * the trim, so the tab badge could report errors the visible (errors-only)
 * view no longer contained.
 */
class ConsoleServiceTest {

    @TempDir
    Path logDir;

    private ConsoleService service() {
        ConsoleService s = new ConsoleService(null, new RestTemplate(),
                new BackendConfig.BotConfig("http://localhost:0", "", ""));
        ReflectionTestUtils.setField(s, "webLogDir", logDir.toString());
        return s;
    }

    private static String access(String time, int status) {
        return "1.2.3.4 - - [" + time + "] \"GET / HTTP/1.1\" " + status + " 5 \"-\" \"x\"";
    }

    @Test
    void countsCoverOnlyTheReturnedWindow() throws IOException {
        // 3 old server errors, then enough newer info traffic to push them out
        // of a 10-line window.
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < 3; i++) sb.append(access("26/Jul/2026:10:00:0" + i + " +0000", 502)).append('\n');
        for (int i = 0; i < 20; i++) sb.append(access("26/Jul/2026:12:00:" + String.format("%02d", i) + " +0000", 200)).append('\n');
        Files.writeString(logDir.resolve("access.log"), sb.toString());

        Map<String, Object> out = service().webConsole(10);
        assertEquals(Boolean.TRUE, out.get("available"));

        @SuppressWarnings("unchecked")
        List<Map<String, Object>> lines = (List<Map<String, Object>>) out.get("lines");
        assertEquals(10, lines.size());
        assertTrue(lines.stream().noneMatch(l -> "error".equals(l.get("level"))),
                "the 502s must have been trimmed out of this window");

        @SuppressWarnings("unchecked")
        Map<String, Object> counts = (Map<String, Object>) out.get("counts");
        assertEquals(0L, counts.get("error"), "badge count must match the visible window");
    }

    @Test
    void errorsInsideTheWindowAreCountedAndLeveled() throws IOException {
        Files.writeString(logDir.resolve("access.log"),
                access("26/Jul/2026:12:00:00 +0000", 200) + "\n"
                        + access("26/Jul/2026:12:00:01 +0000", 502) + "\n"
                        + access("26/Jul/2026:12:00:02 +0000", 404) + "\n");
        Files.writeString(logDir.resolve("error.log"),
                "2026/07/26 12:00:03 [crit] 30#30: *1 something broke\n");

        Map<String, Object> out = service().webConsole(50);

        @SuppressWarnings("unchecked")
        Map<String, Object> counts = (Map<String, Object>) out.get("counts");
        assertEquals(2L, counts.get("error")); // the 502 and the crit line
        assertEquals(1L, counts.get("warn")); // the 404

        @SuppressWarnings("unchecked")
        List<Map<String, Object>> lines = (List<Map<String, Object>>) out.get("lines");
        assertEquals(4, lines.size());
    }
}
