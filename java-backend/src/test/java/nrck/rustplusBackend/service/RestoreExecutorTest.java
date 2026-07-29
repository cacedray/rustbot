package nrck.rustplusBackend.service;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.*;

/**
 * The restore fan-out, and specifically that pacing is a RATE limit rather than
 * just bounded concurrency — eight threads can still put 200 requests on the
 * wire in a couple of seconds, which is the burst the FCM restore has to avoid.
 */
class RestoreExecutorTest {

    private final RestoreExecutor executor = new RestoreExecutor();

    @AfterEach
    void tearDown() {
        executor.shutdown();
    }

    @Test
    void everyTaskRuns() {
        AtomicInteger ran = new AtomicInteger();
        List<Runnable> tasks = new ArrayList<>();
        for (int i = 0; i < 20; i++) tasks.add(ran::incrementAndGet);

        executor.runAll("test", tasks);

        assertEquals(20, ran.get());
    }

    /** One tenant's failure must not abandon the rest of the pass. */
    @Test
    void oneThrowingTaskDoesNotStopTheOthers() {
        AtomicInteger ran = new AtomicInteger();
        List<Runnable> tasks = new ArrayList<>();
        for (int i = 0; i < 10; i++) {
            final int n = i;
            tasks.add(() -> {
                if (n == 3) throw new IllegalStateException("boom");
                ran.incrementAndGet();
            });
        }

        assertDoesNotThrow(() -> executor.runAll("test", tasks));
        assertEquals(9, ran.get());
    }

    @Test
    void unpacedTasksAreNotDelayed() {
        List<Runnable> tasks = new ArrayList<>();
        for (int i = 0; i < 24; i++) tasks.add(() -> {});

        long started = System.currentTimeMillis();
        executor.runAll("test", tasks);

        // 24 no-ops across 8 threads: whatever this costs, it is not pacing.
        assertTrue(System.currentTimeMillis() - started < 500, "unpaced restore should not sleep");
    }

    @Test
    void pacingSpacesStartsAcrossAllThreads() {
        int n = 12;
        long stagger = 40;
        List<Long> starts = Collections.synchronizedList(new ArrayList<>());
        List<Runnable> tasks = new ArrayList<>();
        for (int i = 0; i < n; i++) tasks.add(() -> starts.add(System.currentTimeMillis()));

        long began = System.currentTimeMillis();
        executor.runAll("test", tasks, stagger);
        long elapsed = System.currentTimeMillis() - began;

        assertEquals(n, starts.size());
        // The whole point: with 8 threads these would all start at once unpaced.
        // Jitter is +/-25%, so the floor is (n-1) * stagger * 0.75.
        long floor = (long) ((n - 1) * stagger * 0.75);
        assertTrue(elapsed >= floor,
                "expected >= " + floor + "ms of spacing across " + n + " tasks, got " + elapsed);

        Collections.sort(starts);
        long spanned = starts.get(starts.size() - 1) - starts.get(0);
        assertTrue(spanned >= floor * 0.8,
                "starts should be spread, not clustered; spanned " + spanned + "ms");
    }

    /** A stalled pass must not fire its backlog instantly once threads free up. */
    @Test
    void pacerDoesNotBurstToCatchUp() throws Exception {
        RestoreExecutor.Pacer pacer = new RestoreExecutor.Pacer(30);
        pacer.await();               // claims the first slot
        Thread.sleep(200);           // ...then nothing runs for a while

        long began = System.currentTimeMillis();
        pacer.await();
        pacer.await();
        long elapsed = System.currentTimeMillis() - began;

        // Slots are taken from max(now, next), so the idle time is NOT credited
        // as a licence to fire the next two immediately.
        assertTrue(elapsed >= 20, "second and third slot should still be spaced, took " + elapsed + "ms");
    }

    @Test
    void zeroStaggerIsFreeAndEmptyListIsANoOp() {
        RestoreExecutor.Pacer unpaced = new RestoreExecutor.Pacer(0);
        long began = System.currentTimeMillis();
        for (int i = 0; i < 200; i++) unpaced.await();
        assertTrue(System.currentTimeMillis() - began < 100, "zero stagger must not sleep");

        assertDoesNotThrow(() -> executor.runAll("test", List.of(), 250));
    }
}
