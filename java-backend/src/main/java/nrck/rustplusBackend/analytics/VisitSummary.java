package nrck.rustplusBackend.analytics;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.BufferedReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;

/**
 * Reads the day files back and answers the question the log exists for: how
 * many people came, and how many of them never tried to sign in.
 *
 * <p>Counting is by <b>IP</b>, not by session. A session id is per browser tab
 * and resets on every reload, so counting sessions would report one curious
 * visitor as five. IP over-merges (a household, a mobile carrier NAT) and
 * under-merges (a phone changing networks); it is still the closest cheap
 * stand-in for "a person", and it is the identifier the question was asked in.
 *
 * <p>Pure aggregation over lines, so it is unit-testable without a filesystem:
 * {@link #fold} takes the JSON lines and everything else is plumbing.
 */
public final class VisitSummary {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    /** A visitor "tried to log in" if they reached /login, or clicked something that says so. */
    static boolean looksLikeLoginIntent(String path, String label) {
        String p = path == null ? "" : path.toLowerCase(Locale.ROOT);
        String l = label == null ? "" : label.toLowerCase(Locale.ROOT);
        return p.equals("/login") || p.startsWith("/login?")
                || l.contains("log in") || l.contains("login") || l.contains("sign in");
    }

    public static Map<String, Object> ofFiles(List<Path> files, int maxBytesPerFile) {
        List<String> lines = new ArrayList<>();
        for (Path file : files) {
            try (BufferedReader reader = Files.newBufferedReader(file, StandardCharsets.UTF_8)) {
                long budget = maxBytesPerFile;
                String line;
                while ((line = reader.readLine()) != null && budget > 0) {
                    budget -= line.length();
                    lines.add(line);
                }
            } catch (Exception ignored) {
                // A half-written or unreadable day is not worth failing the page for.
            }
        }
        return fold(lines);
    }

    /** The whole aggregation, over raw JSONL lines. */
    public static Map<String, Object> fold(List<String> lines) {
        Set<String> allIps = new HashSet<>();
        Set<String> loggedInIps = new HashSet<>();
        Set<String> triedLoginIps = new HashSet<>();
        Set<String> users = new HashSet<>();
        Map<String, Integer> pages = new HashMap<>();
        Map<String, Integer> clicks = new HashMap<>();
        Map<String, Set<String>> ipsPerDay = new TreeMap<>();
        Map<String, Integer> eventsPerDay = new TreeMap<>();
        Map<String, Visitor> visitors = new HashMap<>();
        int pageviews = 0;
        int clickCount = 0;
        int malformed = 0;

        for (String line : lines) {
            if (line == null || line.isBlank()) continue;
            JsonNode node;
            try {
                node = MAPPER.readTree(line);
            } catch (Exception e) {
                malformed++;
                continue;
            }
            String type = node.path("type").asText(null);
            String path = node.path("path").asText(null);
            String label = node.path("label").asText(null);
            String ip = node.path("ip").asText("unknown");
            String user = node.path("user").asText(null);
            long ts = node.path("ts").asLong(0);

            allIps.add(ip);
            if (user != null && !user.isBlank()) {
                loggedInIps.add(ip);
                users.add(user);
                // Having a session IS the strongest possible login intent.
                triedLoginIps.add(ip);
            }
            if (looksLikeLoginIntent(path, label)) triedLoginIps.add(ip);

            String day = ts > 0
                    ? Instant.ofEpochMilli(ts).atZone(ZoneOffset.UTC).toLocalDate().toString()
                    : "unknown";
            ipsPerDay.computeIfAbsent(day, k -> new HashSet<>()).add(ip);
            eventsPerDay.merge(day, 1, Integer::sum);

            if (VisitEvent.CLICK.equals(type)) {
                clickCount++;
                if (label != null && !label.isBlank()) clicks.merge(label, 1, Integer::sum);
            } else {
                pageviews++;
                if (path != null) pages.merge(path, 1, Integer::sum);
            }

            Visitor v = visitors.computeIfAbsent(ip, k -> new Visitor(ip));
            v.record(ts, user, path, type);
        }

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("visitors", allIps.size());
        out.put("loggedIn", loggedInIps.size());
        out.put("anonymous", allIps.size() - loggedInIps.size());
        out.put("neverTriedLogin", allIps.size() - triedLoginIps.size());
        out.put("accounts", users.size());
        out.put("pageviews", pageviews);
        out.put("clicks", clickCount);
        out.put("events", pageviews + clickCount);
        out.put("malformedLines", malformed);
        out.put("topPages", topN(pages, 12));
        out.put("topClicks", topN(clicks, 12));

        List<Map<String, Object>> perDay = new ArrayList<>();
        for (Map.Entry<String, Set<String>> e : ipsPerDay.entrySet()) {
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("day", e.getKey());
            row.put("visitors", e.getValue().size());
            row.put("events", eventsPerDay.getOrDefault(e.getKey(), 0));
            perDay.add(row);
        }
        out.put("perDay", perDay);

        List<Visitor> recent = new ArrayList<>(visitors.values());
        recent.sort(Comparator.comparingLong((Visitor v) -> v.lastSeen).reversed());
        List<Map<String, Object>> recentOut = new ArrayList<>();
        for (Visitor v : recent.subList(0, Math.min(40, recent.size()))) recentOut.add(v.toMap());
        out.put("recentVisitors", recentOut);

        return out;
    }

    private static List<Map<String, Object>> topN(Map<String, Integer> counts, int n) {
        return counts.entrySet().stream()
                .sorted(Map.Entry.<String, Integer>comparingByValue().reversed())
                .limit(n)
                .map(e -> {
                    Map<String, Object> row = new LinkedHashMap<>();
                    row.put("name", e.getKey());
                    row.put("count", e.getValue());
                    return row;
                })
                .toList();
    }

    /** One address, folded down to what the admin table shows. */
    private static final class Visitor {
        final String ip;
        long firstSeen = Long.MAX_VALUE;
        long lastSeen = 0;
        String user;
        int pageviews;
        int clicks;
        final Set<String> paths = new HashSet<>();

        Visitor(String ip) {
            this.ip = ip;
        }

        void record(long ts, String user, String path, String type) {
            if (ts > 0) {
                firstSeen = Math.min(firstSeen, ts);
                lastSeen = Math.max(lastSeen, ts);
            }
            if (user != null && !user.isBlank()) this.user = user;
            if (VisitEvent.CLICK.equals(type)) clicks++;
            else pageviews++;
            if (path != null) paths.add(path);
        }

        Map<String, Object> toMap() {
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("ip", ip);
            row.put("user", user);
            row.put("firstSeen", firstSeen == Long.MAX_VALUE ? 0 : firstSeen);
            row.put("lastSeen", lastSeen);
            row.put("pageviews", pageviews);
            row.put("clicks", clicks);
            row.put("pages", paths.size());
            return row;
        }
    }

    private VisitSummary() {}
}
