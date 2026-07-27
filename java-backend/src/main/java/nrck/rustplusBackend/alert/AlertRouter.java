package nrck.rustplusBackend.alert;

import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import java.time.Duration;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * Decides whether an alert is worth sending, then sends it to every configured
 * {@link AlertSink}.
 *
 * <p>The routing is the easy half. The half that decides whether anyone still
 * reads the alerts a month from now is the suppression, so that is where the
 * rules are:
 *
 * <ul>
 *   <li><b>A condition, not an event.</b> {@link #raise} is idempotent per key.
 *       The health monitor re-evaluates every 30 seconds; without this, one
 *       disconnected node-bot would send ~2,880 messages a day and the channel
 *       would be muted by the end of the first one.</li>
 *   <li><b>Re-notification, eventually.</b> A problem that is still there after
 *       {@code alert.renotify} (6h) says so again — otherwise a Friday-evening
 *       outage silently ages into Monday.</li>
 *   <li><b>Resolution notices.</b> {@link #clear} fires only if the condition was
 *       actually active. "It's fixed" is the message that lets someone stop
 *       worrying, and sending it for something that never broke trains people to
 *       ignore the channel.</li>
 *   <li><b>A global ceiling.</b> Past {@code alert.max-per-hour} deliveries the
 *       router stops sending and counts instead, emitting one summary when it
 *       resumes. A storm of 400 alerts is not 400 times as informative as one,
 *       and it is a very effective way to get an account rate-limited by whatever
 *       is on the other end.</li>
 *   <li><b>Bounded memory.</b> Active alerts are capped. Alerting is a
 *       diagnostic, and a diagnostic that OOMs the process it monitors is a
 *       liability — this is the same reasoning that bounded the login-attempt map.</li>
 * </ul>
 *
 * <p>Delivery runs on one daemon thread, never the caller's: a raise happens on
 * request threads (a failed login) and on the scheduler, and neither should be
 * able to block on somebody's webhook endpoint being slow.
 */
@Component
public class AlertRouter {

    private static final Logger log = LoggerFactory.getLogger(AlertRouter.class);

    static final int MAX_ACTIVE = 200;
    static final int HISTORY_SIZE = 100;

    private final List<AlertSink> sinks;

    @Value("${alert.renotify-hours:6}")
    private long renotifyHours = 6;

    @Value("${alert.max-per-hour:60}")
    private int maxPerHour = 60;

    private final Map<String, Active> active = new ConcurrentHashMap<>();
    private final Deque<Alert> history = new ArrayDeque<>();
    private final Deque<Instant> deliveries = new ArrayDeque<>();
    private int suppressed = 0;
    private boolean overflowLogged = false;

    private final ExecutorService deliver = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "alert-delivery");
        t.setDaemon(true);   // never hold up a shutdown for a notification
        return t;
    });

    private record Active(Alert alert, Instant lastNotified) {}

    public AlertRouter(List<AlertSink> sinks) {
        this.sinks = sinks == null ? List.of() : sinks;
        List<String> names = new ArrayList<>();
        for (AlertSink s : this.sinks) if (s.enabled()) names.add(s.name());
        log.info("alerting active with sinks: {}", names.isEmpty() ? "NONE" : String.join(", ", names));
    }

    /**
     * Report that {@code key} is currently wrong. Safe to call repeatedly — the
     * caller is describing a state, not requesting a message.
     */
    public void raise(String key, Alert.Severity severity, String title, String detail) {
        Instant now = Instant.now();
        Active existing = active.get(key);

        if (existing != null) {
            boolean stale = existing.lastNotified()
                    .isBefore(now.minus(Duration.ofHours(renotifyHours)));
            boolean worse = severity.ordinal() > existing.alert().severity().ordinal();
            if (!stale && !worse) {
                return;                                  // already known, already said
            }
        } else if (active.size() >= MAX_ACTIVE) {
            if (!overflowLogged) {
                overflowLogged = true;
                log.error("alert table full at {} active conditions - dropping new keys "
                        + "until some clear. Something is generating alerts in a loop.", MAX_ACTIVE);
            }
            return;
        }

        Alert alert = new Alert(key, severity, title, detail, now, false);
        active.put(key, new Active(alert, now));
        dispatch(alert);
    }

    /** Report that {@code key} is fine again. Silent if it was never raised. */
    public void clear(String key) {
        Active was = active.remove(key);
        if (was == null) return;
        overflowLogged = false;
        dispatch(new Alert(key, was.alert().severity(),
                was.alert().title(), "recovered", Instant.now(), true));
    }

    /** Whether a condition is currently raised — lets a caller avoid recomputing detail. */
    public boolean isActive(String key) {
        return active.containsKey(key);
    }

    public List<Alert> active() {
        List<Alert> out = new ArrayList<>();
        for (Active a : active.values()) out.add(a.alert());
        out.sort((x, y) -> y.at().compareTo(x.at()));
        return out;
    }

    public List<Alert> history() {
        synchronized (history) {
            return new ArrayList<>(history);
        }
    }

    /** For the admin panel: what alerting would actually do right now. */
    public Map<String, Object> status() {
        List<Map<String, Object>> sinkStates = new ArrayList<>();
        for (AlertSink s : sinks) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("name", s.name());
            m.put("enabled", s.enabled());
            sinkStates.add(m);
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("sinks", sinkStates);
        out.put("activeCount", active.size());
        out.put("suppressed", suppressed);
        out.put("renotifyHours", renotifyHours);
        out.put("maxPerHour", maxPerHour);
        return out;
    }

    private void dispatch(Alert alert) {
        synchronized (history) {
            history.addLast(alert);
            while (history.size() > HISTORY_SIZE) history.removeFirst();
        }

        if (!withinRateLimit()) {
            suppressed++;
            return;
        }
        int wasSuppressed = suppressed;
        suppressed = 0;

        deliver.submit(() -> {
            if (wasSuppressed > 0) {
                log.warn("{} alert(s) were suppressed by the per-hour ceiling before this one",
                        wasSuppressed);
            }
            for (AlertSink sink : sinks) {
                if (!sink.enabled()) continue;
                try {
                    sink.deliver(alert);
                } catch (Exception e) {
                    // Never rethrow: one dead channel must not stop the others,
                    // and an alert about the alerting is a loop.
                    log.error("alert sink '{}' failed to deliver {}: {}",
                            sink.name(), alert.key(), e.toString());
                }
            }
        });
    }

    private synchronized boolean withinRateLimit() {
        Instant cutoff = Instant.now().minus(Duration.ofHours(1));
        while (!deliveries.isEmpty() && deliveries.peekFirst().isBefore(cutoff)) {
            deliveries.removeFirst();
        }
        if (deliveries.size() >= maxPerHour) return false;
        deliveries.addLast(Instant.now());
        return true;
    }

    /**
     * Block until everything queued so far has been delivered.
     *
     * <p>Exists for tests. The delivery executor is single-threaded and FIFO, so
     * a task that does nothing completes only after every task submitted before
     * it — which makes this exact rather than a sleep long enough to probably
     * work. A timing-based test of an asynchronous queue is a test that fails on
     * a busy machine and gets deleted.
     */
    void awaitDelivery() throws Exception {
        deliver.submit(() -> {}).get(10, TimeUnit.SECONDS);
    }

    @PreDestroy
    void shutdown() {
        deliver.shutdown();
        try {
            // Give an in-flight notification a moment, but never hang a redeploy on it.
            if (!deliver.awaitTermination(3, TimeUnit.SECONDS)) deliver.shutdownNow();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            deliver.shutdownNow();
        }
    }
}
