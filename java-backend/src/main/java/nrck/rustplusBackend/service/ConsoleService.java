package nrck.rustplusBackend.service;

import nrck.rustplusBackend.BackendConfig;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestTemplate;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The admin panel's console viewer: one endpoint shape for three services.
 *
 * <ul>
 *   <li><b>backend</b> — this process's own log tail ({@link ConsoleLogBuffer})</li>
 *   <li><b>node</b> — proxied from node-bot's control surface {@code GET /console}
 *       (the shared RestTemplate attaches the control key)</li>
 *   <li><b>web</b> — nginx access+error logs tailed from the shared
 *       {@code web_logs} volume ({@code WEB_LOG_DIR}); "not mounted" answers
 *       {@code available:false} instead of an error, so a dev setup without the
 *       volume degrades honestly</li>
 * </ul>
 */
@Service
public class ConsoleService {

    static final int DEFAULT_LINES = 300;
    static final int MAX_LINES = 1000;
    // Read at most this much from the end of each nginx log file per poll.
    static final int TAIL_BYTES = 256 * 1024;

    private final ConsoleLogBuffer consoleLogBuffer;
    private final RestTemplate restTemplate;
    private final BackendConfig.BotConfig botConfig;

    @Value("${web.log-dir:}")
    private String webLogDir;

    // nginx error log:  2026/07/26 12:34:56 [error] 30#30: *1 message...
    private static final Pattern ERROR_LINE =
            Pattern.compile("^(\\d{4}/\\d{2}/\\d{2} \\d{2}:\\d{2}:\\d{2}) \\[(\\w+)] ");
    private static final DateTimeFormatter ERROR_TS =
            DateTimeFormatter.ofPattern("yyyy/MM/dd HH:mm:ss");
    // nginx access log (combined): ... [26/Jul/2026:12:34:56 +0000] "GET / HTTP/1.1" 200 ...
    private static final Pattern ACCESS_LINE =
            Pattern.compile("\\[(\\d{2}/\\w{3}/\\d{4}:\\d{2}:\\d{2}:\\d{2} [+-]\\d{4})] \"[^\"]*\" (\\d{3}) ");
    private static final DateTimeFormatter ACCESS_TS =
            DateTimeFormatter.ofPattern("dd/MMM/yyyy:HH:mm:ss Z", Locale.ENGLISH);

    public ConsoleService(ConsoleLogBuffer consoleLogBuffer, RestTemplate restTemplate,
                          BackendConfig.BotConfig botConfig) {
        this.consoleLogBuffer = consoleLogBuffer;
        this.restTemplate = restTemplate;
        this.botConfig = botConfig;
    }

    public ResponseEntity<?> console(String source, Integer lines) {
        int n = lines == null ? DEFAULT_LINES : Math.max(1, Math.min(lines, MAX_LINES));
        return switch (source) {
            case "backend" -> ResponseEntity.ok(consoleLogBuffer.snapshot(n));
            case "node" -> nodeConsole(n);
            case "web" -> ResponseEntity.ok(webConsole(n));
            default -> ResponseEntity.status(HttpStatus.NOT_FOUND)
                    .contentType(MediaType.APPLICATION_JSON)
                    .body("{\"error\":\"unknown console source\"}");
        };
    }

    private ResponseEntity<String> nodeConsole(int lines) {
        try {
            String body = restTemplate.getForObject(
                    botConfig.REST_URL() + "/console?lines=" + lines, String.class);
            return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON).body(body);
        } catch (Exception e) {
            return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON)
                    .body("{\"available\":false,\"source\":\"node\",\"note\":\"node-bot unreachable\"}");
        }
    }

    // ---- nginx (web) ----

    Map<String, Object> webConsole(int lines) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("source", "web");
        if (webLogDir == null || webLogDir.isBlank()) {
            out.put("available", false);
            out.put("note", "WEB_LOG_DIR not configured - web console needs the shared web_logs volume");
            return out;
        }
        Path dir = Path.of(webLogDir);
        Path access = dir.resolve("access.log");
        Path error = dir.resolve("error.log");
        if (!Files.isDirectory(dir) || (!Files.exists(access) && !Files.exists(error))) {
            out.put("available", false);
            out.put("note", "no nginx logs at " + webLogDir + " - is the web_logs volume mounted?");
            return out;
        }

        List<Map<String, Object>> merged = new ArrayList<>();
        parseTail(error, this::parseErrorLine, merged);
        parseTail(access, this::parseAccessLine, merged);
        merged.sort(Comparator.comparingLong(e -> (long) e.get("ts")));
        if (merged.size() > lines) merged = merged.subList(merged.size() - lines, merged.size());

        // Counted over the SAME trimmed window the lines cover. They were
        // counted over the whole 256KB disk tail before the trim, so on a busy
        // access log the badge reported 5xx lines that newer info traffic had
        // already pushed out of the visible window — "9 errors" over a tail
        // whose errors-only view was empty.
        long errors = 0;
        long warns = 0;
        for (Map<String, Object> entry : merged) {
            String level = (String) entry.get("level");
            if (isErrorLevel(level)) errors++;
            else if ("warn".equals(level)) warns++;
        }

        out.put("available", true);
        out.put("lines", merged);
        out.put("counts", Map.of("error", errors, "warn", warns));
        // Unlike backend/node, the counts here cover only the visible tail,
        // not process lifetime — say so rather than imply parity.
        out.put("note", "counts cover the visible tail only");
        return out;
    }

    private static boolean isErrorLevel(String level) {
        return "error".equals(level) || "crit".equals(level) || "alert".equals(level)
                || "emerg".equals(level);
    }

    private interface LineParser {
        Map<String, Object> parse(String raw, long fallbackTs);
    }

    private void parseTail(Path file, LineParser parser, List<Map<String, Object>> sink) {
        for (String raw : tailLines(file)) {
            if (raw.isBlank()) continue;
            long fallback = sink.isEmpty() ? 0L : (long) sink.get(sink.size() - 1).get("ts");
            sink.add(parser.parse(raw, fallback));
        }
    }

    private Map<String, Object> parseErrorLine(String raw, long fallbackTs) {
        long ts = fallbackTs;
        String level = "error";
        Matcher m = ERROR_LINE.matcher(raw);
        if (m.find()) {
            level = m.group(2).toLowerCase();
            try {
                // Containers run UTC; nginx's error log has no zone marker.
                ts = LocalDateTime.parse(m.group(1), ERROR_TS).toInstant(ZoneOffset.UTC).toEpochMilli();
            } catch (Exception ignored) { /* keep fallback */ }
        }
        return entry(ts, level, raw);
    }

    private Map<String, Object> parseAccessLine(String raw, long fallbackTs) {
        long ts = fallbackTs;
        String level = "info";
        Matcher m = ACCESS_LINE.matcher(raw);
        if (m.find()) {
            try {
                ts = OffsetDateTime.parse(m.group(1), ACCESS_TS).toInstant().toEpochMilli();
            } catch (Exception ignored) { /* keep fallback */ }
            int status = Integer.parseInt(m.group(2));
            if (status >= 500) level = "error";
            else if (status >= 400) level = "warn";
        }
        return entry(ts, level, raw);
    }

    private static Map<String, Object> entry(long ts, String level, String text) {
        Map<String, Object> e = new LinkedHashMap<>();
        e.put("ts", ts);
        e.put("level", level);
        e.put("text", text);
        return e;
    }

    /** Last {@code TAIL_BYTES} of the file as lines; empty on any I/O trouble. */
    private static List<String> tailLines(Path file) {
        if (!Files.isRegularFile(file)) return List.of();
        try (FileChannel channel = FileChannel.open(file, StandardOpenOption.READ)) {
            long size = channel.size();
            long from = Math.max(0, size - TAIL_BYTES);
            ByteBuffer buf = ByteBuffer.allocate((int) (size - from));
            channel.read(buf, from);
            String text = new String(buf.array(), 0, buf.position(), StandardCharsets.UTF_8);
            String[] lines = text.split("\n");
            List<String> out = new ArrayList<>(lines.length);
            // A mid-file start means the first "line" is a fragment — drop it.
            for (int i = (from > 0 && lines.length > 0) ? 1 : 0; i < lines.length; i++) {
                out.add(lines[i]);
            }
            return out;
        } catch (IOException e) {
            return List.of();
        }
    }
}
