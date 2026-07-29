package nrck.rustplusBackend.service;

import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

/**
 * Bounded fan-out for the restore paths that run when node-bot reconnects.
 *
 * <p>Both of them — restarting every running bot, and re-asserting every user's
 * FCM listener — were sequential HTTP calls on a single thread. That is fine for
 * a handful of users and quadratic misery at scale: with a 15s read timeout,
 * one unresponsive call holds up every tenant queued behind it, which is exactly
 * how a single stuck FCM connect used to stall the whole restore.
 *
 * <p>Concurrency is deliberately modest. The point is to stop one slow call
 * blocking everyone, not to flood node-bot — it is a single Node process, and
 * both endpoints being restored are idempotent but not free.
 */
@Service
public class RestoreExecutor {

    private static final Logger log = LoggerFactory.getLogger(RestoreExecutor.class);

    private static final int PARALLELISM = 8;
    /** Ceiling on one whole restore pass, so a wedged node can't hold a thread forever. */
    private static final long OVERALL_TIMEOUT_MINUTES = 5;

    private final ExecutorService pool = Executors.newFixedThreadPool(PARALLELISM, runnable -> {
        Thread thread = new Thread(runnable, "restore");
        thread.setDaemon(true); // never hold up JVM shutdown
        return thread;
    });

    /**
     * Run every task with bounded concurrency and wait for them all.
     *
     * <p>A task that throws is logged and skipped — one tenant's failure must not
     * abandon the rest of the restore, which is the behaviour the sequential loop
     * had by accident (each call caught its own errors) and which is easy to lose
     * when parallelising.
     */
    public void runAll(String what, List<Runnable> tasks) {
        runAll(what, tasks, 0);
    }

    /**
     * As above, but with a minimum gap between task STARTS.
     *
     * <p>Bounded concurrency alone is not a rate limit. Eight threads churning
     * through 200 short tasks still puts 200 requests on the wire in a few
     * seconds, which is a burst to whatever is on the other end — and for the FCM
     * restore the other end is Google, receiving every listener's MCS login at
     * once from a single IP.
     *
     * <p>Paced from a shared clock rather than per-task sleeps, so the interval is
     * between starts across ALL threads, not per thread. Jittered for the same
     * reason {@code reconnectPolicy.js} jitters dials: an evenly-spaced burst is
     * still a pattern, and identical spacing every restart re-synchronises the
     * very clients this is trying to spread.
     *
     * <p>Threads do sit in the sleep. That is the intended trade — this pool
     * exists only for restores, and holding a daemon thread briefly is cheaper
     * than a second scheduler for a path that runs on reconnect.
     */
    public void runAll(String what, List<Runnable> tasks, long staggerMs) {
        if (tasks.isEmpty()) return;
        long startedAt = System.currentTimeMillis();

        Pacer pacer = new Pacer(staggerMs);
        List<Future<?>> futures = new ArrayList<>(tasks.size());
        for (Runnable task : tasks) {
            futures.add(pool.submit(() -> {
                pacer.await();
                task.run();
            }));
        }

        long deadline = startedAt + TimeUnit.MINUTES.toMillis(OVERALL_TIMEOUT_MINUTES);
        int failed = 0;
        for (Future<?> future : futures) {
            long remaining = deadline - System.currentTimeMillis();
            try {
                future.get(Math.max(remaining, 0), TimeUnit.MILLISECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                log.warn("{} restore interrupted", what);
                return;
            } catch (Exception e) {
                failed++;
            }
        }

        log.info("{} restore finished: {} tasks, {} failed, {}ms",
                what, tasks.size(), failed, System.currentTimeMillis() - startedAt);
    }

    @PreDestroy
    public void shutdown() {
        pool.shutdownNow();
    }

    /**
     * Hands out start times spaced at least {@code intervalMs} apart, ±25%.
     *
     * <p>Package-private and clock-injectable so the spacing can be asserted
     * without a real 200-task restore.
     */
    static final class Pacer {
        private static final double JITTER = 0.25;

        private final long intervalMs;
        private long nextStartAt = 0;

        Pacer(long intervalMs) {
            this.intervalMs = Math.max(0, intervalMs);
        }

        /** Blocks until this caller's turn. Returns immediately when unpaced. */
        void await() {
            if (intervalMs == 0) return;
            long waitMs;
            synchronized (this) {
                long now = System.currentTimeMillis();
                // max(now, nextStartAt): a pass that stalls (a slow task holding
                // every thread) must not then fire its backlog instantly to
                // "catch up" — that is the burst this exists to prevent.
                long slot = Math.max(now, nextStartAt);
                double spread = 1 + (Math.random() * 2 - 1) * JITTER;
                nextStartAt = slot + Math.round(intervalMs * spread);
                waitMs = slot - now;
            }
            if (waitMs <= 0) return;
            try {
                Thread.sleep(waitMs);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
    }
}
