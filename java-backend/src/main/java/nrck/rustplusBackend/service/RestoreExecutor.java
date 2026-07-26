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
        if (tasks.isEmpty()) return;
        long startedAt = System.currentTimeMillis();

        List<Future<?>> futures = new ArrayList<>(tasks.size());
        for (Runnable task : tasks) {
            futures.add(pool.submit(task));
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
}
