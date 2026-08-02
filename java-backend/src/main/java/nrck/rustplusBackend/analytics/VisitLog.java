package nrck.rustplusBackend.analytics;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.stream.Stream;

/**
 * The visitor log: one JSONL file per UTC day, on a volume, outside the
 * database.
 *
 * <p>A file rather than a collection on purpose. This is public,
 * unauthenticated traffic; it is written far more often than it is read, it is
 * disposable, and it must be greppable and copyable off the box for whatever
 * ad-hoc analysis someone wants a week later. None of that argues for Mongo,
 * and putting anonymous traffic in the database puts it in the backup too.
 *
 * <p>Unset {@code analytics.log-dir} disables collection entirely rather than
 * failing: a dev checkout with no volume mounted should run, and the endpoint
 * should say "off" instead of erroring on every beacon.
 *
 * <h2>Two limits, both because the writer is reachable by anyone</h2>
 * <ul>
 *   <li><b>Daily byte cap.</b> Past {@code analytics.max-mb-per-day} the day's
 *       file stops growing and says so once. A public append-only endpoint with
 *       no ceiling is a disk-fill waiting to happen, and this box has no swap.</li>
 *   <li><b>Retention.</b> Files older than {@code analytics.retention-days} are
 *       deleted on the daily sweep. "Analyse a week of traffic" does not mean
 *       keeping every visitor's IP forever.</li>
 * </ul>
 */
@Component
public class VisitLog {

    private static final Logger log = LoggerFactory.getLogger(VisitLog.class);
    private static final String PREFIX = "visits-";
    private static final String SUFFIX = ".jsonl";

    private final ObjectMapper mapper = new ObjectMapper();
    private final Object writeLock = new Object();

    @Value("${analytics.log-dir:}")
    private String logDir;

    @Value("${analytics.retention-days:30}")
    private int retentionDays;

    @Value("${analytics.max-mb-per-day:32}")
    private int maxMbPerDay;

    /** Whether the day's cap has already been reported, so it is said once. */
    private String cappedDay = null;

    public boolean enabled() {
        return logDir != null && !logDir.isBlank();
    }

    /** The file a given instant belongs to. Days are UTC — containers run UTC. */
    Path fileFor(long epochMillis) {
        LocalDate day = Instant.ofEpochMilli(epochMillis).atZone(ZoneOffset.UTC).toLocalDate();
        return Path.of(logDir).resolve(PREFIX + day + SUFFIX);
    }

    /**
     * Append one event. Never throws: a failed analytics write must not turn
     * into a failed request, and the caller is a fire-and-forget beacon that
     * would have no idea what to do with an error anyway.
     */
    public void append(VisitEvent event) {
        if (!enabled() || !event.isValid()) return;
        try {
            Path file = fileFor(event.ts());
            synchronized (writeLock) {
                Files.createDirectories(file.getParent());
                if (overCap(file)) return;
                Files.writeString(file, toJson(event) + "\n", StandardCharsets.UTF_8,
                        StandardOpenOption.CREATE, StandardOpenOption.APPEND);
            }
        } catch (Exception e) {
            log.debug("visit log write failed: {}", e.getMessage());
        }
    }

    private boolean overCap(Path file) throws IOException {
        if (!Files.exists(file)) return false;
        if (Files.size(file) < (long) maxMbPerDay * 1024 * 1024) return false;
        String day = file.getFileName().toString();
        if (!day.equals(cappedDay)) {
            cappedDay = day;
            log.warn("visit log {} hit the {}MB daily cap - dropping further events today",
                    day, maxMbPerDay);
        }
        return true;
    }

    String toJson(VisitEvent e) {
        ObjectNode node = mapper.createObjectNode();
        node.put("ts", e.ts());
        node.put("type", e.type());
        node.put("path", e.path());
        if (e.label() != null) node.put("label", e.label());
        if (e.ref() != null) node.put("ref", e.ref());
        if (e.sessionId() != null) node.put("sid", e.sessionId());
        if (e.ip() != null) node.put("ip", e.ip());
        if (e.user() != null) node.put("user", e.user());
        if (e.userAgent() != null) node.put("ua", e.userAgent());
        return node.toString();
    }

    /** The day files, newest first, at most {@code days} of them. */
    public List<Path> recentFiles(int days) {
        if (!enabled()) return List.of();
        Path dir = Path.of(logDir);
        if (!Files.isDirectory(dir)) return List.of();
        try (Stream<Path> files = Files.list(dir)) {
            return files
                    .filter(p -> p.getFileName().toString().startsWith(PREFIX)
                            && p.getFileName().toString().endsWith(SUFFIX))
                    .sorted(Comparator.comparing((Path p) -> p.getFileName().toString()).reversed())
                    .limit(Math.max(1, days))
                    .toList();
        } catch (IOException e) {
            log.debug("visit log listing failed: {}", e.getMessage());
            return List.of();
        }
    }

    /** Delete day files past the retention window. Returns how many went. */
    public int prune() {
        if (!enabled() || retentionDays <= 0) return 0;
        Path dir = Path.of(logDir);
        if (!Files.isDirectory(dir)) return 0;
        String cutoff = PREFIX + LocalDate.now(ZoneOffset.UTC).minusDays(retentionDays) + SUFFIX;
        List<Path> doomed = new ArrayList<>();
        try (Stream<Path> files = Files.list(dir)) {
            files.filter(p -> {
                String name = p.getFileName().toString();
                // Lexicographic works because the name carries an ISO date.
                return name.startsWith(PREFIX) && name.endsWith(SUFFIX) && name.compareTo(cutoff) < 0;
            }).forEach(doomed::add);
        } catch (IOException e) {
            log.debug("visit log prune listing failed: {}", e.getMessage());
            return 0;
        }
        int gone = 0;
        for (Path p : doomed) {
            try {
                Files.delete(p);
                gone++;
            } catch (IOException e) {
                log.debug("could not delete {}: {}", p, e.getMessage());
            }
        }
        if (gone > 0) log.info("visit log: pruned {} file(s) older than {} days", gone, retentionDays);
        return gone;
    }
}
