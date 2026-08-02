package nrck.rustplusBackend.analytics;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Per-IP ceiling on the public collector.
 *
 * <p>The endpoint takes no credential and writes to disk, so the only thing
 * between a bored visitor with a for-loop and the day's byte cap is this. A
 * fixed window per IP is enough: the goal is a ceiling, not fairness, and the
 * cost of being slightly generous at a window boundary is two windows' worth of
 * events from one address.
 *
 * <p>The map is swept when it grows rather than on a timer — this runs on a
 * public path and a timer thread for a few hundred entries is not worth it.
 */
public class VisitRateLimiter {

    private final int maxPerWindow;
    private final long windowMs;
    private final int sweepAbove;

    private final Map<String, Window> windows = new ConcurrentHashMap<>();

    public VisitRateLimiter(int maxPerWindow, long windowMs) {
        this(maxPerWindow, windowMs, 10_000);
    }

    VisitRateLimiter(int maxPerWindow, long windowMs, int sweepAbove) {
        this.maxPerWindow = maxPerWindow;
        this.windowMs = windowMs;
        this.sweepAbove = sweepAbove;
    }

    private static final class Window {
        long startedAt;
        int count;
    }

    /** True if this IP may record one more event now. */
    public boolean allow(String ip, long nowMs) {
        if (ip == null || ip.isBlank()) ip = "unknown";
        if (windows.size() > sweepAbove) sweep(nowMs);

        Window w = windows.computeIfAbsent(ip, k -> new Window());
        synchronized (w) {
            if (nowMs - w.startedAt >= windowMs) {
                w.startedAt = nowMs;
                w.count = 0;
            }
            if (w.count >= maxPerWindow) return false;
            w.count++;
            return true;
        }
    }

    private void sweep(long nowMs) {
        windows.entrySet().removeIf(e -> {
            Window w = e.getValue();
            synchronized (w) {
                return nowMs - w.startedAt >= windowMs;
            }
        });
    }

    int tracked() {
        return windows.size();
    }
}
