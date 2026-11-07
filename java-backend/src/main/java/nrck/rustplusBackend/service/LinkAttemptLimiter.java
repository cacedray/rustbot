package nrck.rustplusBackend.service;

import java.util.ArrayDeque;
import java.util.Deque;
import java.util.HashMap;
import java.util.Map;

/**
 * At most {@value #MAX_ATTEMPTS} Rust+ link attempts per user per rolling hour.
 *
 * <p>Every attempt makes node-bot call Facepunch's {@code push/register} with a
 * token the browser handed us, and Facepunch's 4xx/429 on that path count toward
 * node-bot's relay gate (pseudo-bot {@code link:<userId>}). One user hammering
 * "Link with Rust+" must not be able to walk the whole stack toward a tripped
 * gate, and nobody needs more than a handful of tries in an hour.
 *
 * <p>In memory, like {@code LoginAttemptService}: a backend restart forgets the
 * counts, which is fine for a limit measured in minutes. Bounded, so a flood of
 * distinct accounts cannot grow it without end. Pure apart from the clock the
 * caller passes in.
 */
final class LinkAttemptLimiter {

    static final int MAX_ATTEMPTS = 5;
    static final long WINDOW_MS = 60L * 60 * 1000;
    private static final int MAX_TRACKED_USERS = 10_000;

    private final Map<String, Deque<Long>> attempts = new HashMap<>();

    /**
     * Records an attempt if one is allowed now.
     *
     * @return 0 when the attempt is allowed (and has been counted), else how many
     *         ms until the oldest counted attempt leaves the window
     */
    synchronized long tryAcquire(String userId, long nowMs) {
        Deque<Long> mine = attempts.computeIfAbsent(userId, k -> new ArrayDeque<>());
        while (!mine.isEmpty() && nowMs - mine.peekFirst() >= WINDOW_MS) mine.pollFirst();
        if (mine.size() >= MAX_ATTEMPTS) {
            return Math.max(1, WINDOW_MS - (nowMs - mine.peekFirst()));
        }
        mine.addLast(nowMs);
        if (attempts.size() > MAX_TRACKED_USERS) prune(nowMs);
        return 0;
    }

    private void prune(long nowMs) {
        attempts.values().removeIf(d -> d.isEmpty() || nowMs - d.peekLast() >= WINDOW_MS);
    }
}
