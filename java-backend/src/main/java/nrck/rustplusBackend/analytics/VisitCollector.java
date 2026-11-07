package nrck.rustplusBackend.analytics;

import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import nrck.rustplusBackend.observability.EventLog;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * Takes one beacon from a browser and decides what happens to it.
 *
 * <p>Two destinations, deliberately different:
 * <ul>
 *   <li><b>The JSONL file</b> gets everything — every page view and every click.
 *       That is the raw material for "what did people actually do", and it is
 *       meant to be read a week later, not live.</li>
 *   <li><b>The event log</b> (so, the admin console) gets ONE line per visiting
 *       session: {@code site.visit}. Not one per page view — a visitor clicking
 *       through five pages is one arrival, and a console that says so five times
 *       is the noise this whole change exists to remove. The matching
 *       "user x signed in" line already exists as {@code auth.login.ok}.</li>
 * </ul>
 */
@Service
public class VisitCollector {

    /** How long a session id counts as "already announced". */
    static final long SESSION_TTL_MS = 6 * 60 * 60 * 1000L;
    /** Ceiling on the announced-session map, so a beacon flood cannot grow it forever. */
    static final int MAX_SESSIONS = 20_000;

    private final VisitLog visitLog;
    private final EventLog events;
    private final VisitRateLimiter limiter;

    /** sessionId -> when it was first seen. Insertion-ordered so the oldest evicts first. */
    private final LinkedHashMap<String, Long> announced = new LinkedHashMap<>();

    public VisitCollector(VisitLog visitLog, EventLog events,
                          @Value("${analytics.max-events-per-minute:120}") int maxPerMinute) {
        this.visitLog = visitLog;
        this.events = events;
        this.limiter = new VisitRateLimiter(maxPerMinute, 60_000);
    }

    public boolean enabled() {
        return visitLog.enabled();
    }

    /**
     * @return false when the caller is over its per-IP ceiling. The caller still
     *         answers 204 either way — a beacon has nothing useful to do with a
     *         refusal, and saying "you are being limited" only helps someone
     *         calibrate around it.
     */
    public boolean record(VisitEvent event) {
        if (!visitLog.enabled()) return true;
        if (!limiter.allow(event.ip(), event.ts())) return false;
        if (!event.isValid()) return true;

        visitLog.append(event);
        if (VisitEvent.PAGEVIEW.equals(event.type()) && firstOfSession(event)) {
            events.event("site.visit")
                    .with("ip", event.ip())
                    .with("path", event.path())
                    .with("user", event.isAnonymous() ? "anonymous" : event.user())
                    .with("ref", event.ref() == null ? "direct" : event.ref())
                    .info();
        }
        return true;
    }

    /**
     * True the first time a session id is seen. A beacon with no session id is
     * treated as its own arrival — that is a visitor whose browser gave us
     * nothing to correlate with, and silently dropping it would undercount.
     */
    boolean firstOfSession(VisitEvent event) {
        String sid = event.sessionId();
        if (sid == null) return true;
        synchronized (announced) {
            Long seen = announced.get(sid);
            if (seen != null && event.ts() - seen < SESSION_TTL_MS) return false;
            announced.put(sid, event.ts());
            while (announced.size() > MAX_SESSIONS) {
                announced.remove(announced.keySet().iterator().next());
            }
            return true;
        }
    }

    // An explicit executor, NOT @Scheduled. When this was written the application
    // never called @EnableScheduling, so a @Scheduled annotation here would have
    // been a retention policy that silently never ran. Scheduling is on since
    // 2026-11-07 (SchedulingConfig), but the executor stays: it does not depend
    // on that switch, or on Spring's single scheduler thread being free.
    private ScheduledExecutorService housekeeper;

    @PostConstruct
    void startHousekeeping() {
        if (!visitLog.enabled()) return;
        housekeeper = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "visit-log-housekeeping");
            t.setDaemon(true);
            return t;
        });
        housekeeper.scheduleWithFixedDelay(this::housekeeping, 1, 24 * 60, TimeUnit.MINUTES);
    }

    @PreDestroy
    void stopHousekeeping() {
        if (housekeeper != null) housekeeper.shutdownNow();
    }

    /**
     * Daily: drop day files past retention, and forget stale sessions. Never
     * throws — the executor drops a task that raises, and a retention sweep that
     * silently stopped running is exactly the failure nobody sees.
     */
    void housekeeping() {
        try {
            visitLog.prune();
            long now = System.currentTimeMillis();
            synchronized (announced) {
                announced.entrySet().removeIf(e -> now - e.getValue() > SESSION_TTL_MS);
            }
        } catch (Exception e) {
            events.event("analytics.housekeeping.failed").with("error", e.getMessage()).warn();
        }
    }

    /** Shape of the summary when collection is off, so the page can say why. */
    public Map<String, Object> disabledSummary() {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("available", false);
        out.put("note", "ANALYTICS_LOG_DIR is not set - visitor collection is off on this stack");
        return out;
    }
}
