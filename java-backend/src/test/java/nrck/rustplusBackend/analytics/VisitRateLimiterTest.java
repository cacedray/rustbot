package nrck.rustplusBackend.analytics;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.*;

/** The only ceiling on an endpoint that takes no credential and writes to disk. */
class VisitRateLimiterTest {

    @Test
    void aBurstFromOneAddressIsCutOffAtTheLimit() {
        VisitRateLimiter limiter = new VisitRateLimiter(3, 60_000);

        assertTrue(limiter.allow("1.1.1.1", 0));
        assertTrue(limiter.allow("1.1.1.1", 1));
        assertTrue(limiter.allow("1.1.1.1", 2));
        assertFalse(limiter.allow("1.1.1.1", 3));
    }

    @Test
    void oneNoisyAddressCannotSilenceEveryoneElse() {
        VisitRateLimiter limiter = new VisitRateLimiter(1, 60_000);

        assertTrue(limiter.allow("1.1.1.1", 0));
        assertFalse(limiter.allow("1.1.1.1", 1));
        assertTrue(limiter.allow("2.2.2.2", 1), "budgets are per address");
    }

    @Test
    void theWindowRefills() {
        VisitRateLimiter limiter = new VisitRateLimiter(1, 60_000);

        assertTrue(limiter.allow("1.1.1.1", 0));
        assertFalse(limiter.allow("1.1.1.1", 59_999));
        assertTrue(limiter.allow("1.1.1.1", 60_000));
    }

    /** An IP-less caller must be metered, not exempt. */
    @Test
    void unknownAddressesShareOneBudget() {
        VisitRateLimiter limiter = new VisitRateLimiter(1, 60_000);

        assertTrue(limiter.allow(null, 0));
        assertFalse(limiter.allow("", 1));
    }

    @Test
    void theMapIsSweptRatherThanGrowingForever() {
        VisitRateLimiter limiter = new VisitRateLimiter(10, 1_000, 5);

        for (int i = 0; i < 6; i++) limiter.allow("10.0.0." + i, 0);
        assertEquals(6, limiter.tracked());

        // Past the window, the next call sweeps everything stale before adding.
        limiter.allow("10.0.1.1", 5_000);
        assertEquals(1, limiter.tracked());
    }
}
