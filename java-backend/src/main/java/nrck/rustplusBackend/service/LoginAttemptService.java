package nrck.rustplusBackend.service;

import nrck.rustplusBackend.alert.Alert;
import nrck.rustplusBackend.observability.EventLog;
import org.springframework.stereotype.Service;

import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Per-account brake on password guessing: {@value #MAX_FAILURES} wrong passwords
 * for the same username inside {@value #WINDOW_MS}ms locks that account out of
 * /auth/login for {@value #LOCKOUT_MS}ms, regardless of where the attempts came
 * from.
 *
 * <p>This is the half of the brute-force defence that does not depend on
 * identifying the caller. The IP limiter in
 * {@link nrck.rustplusBackend.AuthRateLimitFilter} throttles spraying across many
 * accounts, but every IP-keyed limiter is only as good as the proxy chain feeding
 * it; a counter keyed on the account being attacked cannot be reset by rotating a
 * header, a source address, or a Tor circuit.
 *
 * <p>Deliberately NOT persisted on the user document: a lockout is a transient
 * defensive state, and keeping it in memory means a restart cannot leave a real
 * user permanently locked out. The cost is that a restart also clears an
 * attacker's progress — acceptable, since the IP limiter still applies and a
 * backend restart is not something an attacker can trigger.
 *
 * <p>Counters are keyed on the lowercased username so case variants of the same
 * account share one budget. An unknown username is counted too — refusing to
 * distinguish "no such user" from "wrong password" is what keeps the endpoint
 * from being a username oracle.
 */
@Service
public class LoginAttemptService {

    private static final int MAX_FAILURES = 10;
    private static final long WINDOW_MS = 15 * 60_000L;
    private static final long LOCKOUT_MS = 15 * 60_000L;
    /** Cap so a spray of invented usernames cannot grow the map unbounded. */
    private static final int MAX_TRACKED_ACCOUNTS = 10_000;

    private record Attempts(int failures, long firstFailureMs, long lockedUntilMs) {
    }

    private final Map<String, Attempts> attempts = new ConcurrentHashMap<>();

    private final EventLog events;

    public LoginAttemptService(EventLog events) {
        this.events = events;
    }

    /** True while this account is locked; callers should answer 429 without checking the password. */
    public boolean isLocked(String username) {
        Attempts current = attempts.get(key(username));
        return current != null && now() < current.lockedUntilMs();
    }

    /** Seconds the caller should wait, for the Retry-After header. Never negative. */
    public long retryAfterSeconds(String username) {
        Attempts current = attempts.get(key(username));
        if (current == null) return 0;
        long remaining = current.lockedUntilMs() - now();
        return remaining <= 0 ? 0 : (remaining + 999) / 1000;
    }

    public void recordFailure(String username) {
        long now = now();
        evictIfCrowded(now);
        Attempts after = attempts.compute(key(username), (k, existing) -> {
            // Start a fresh window when there is none, when the old one has aged
            // out, or when a previous lockout has fully expired.
            if (existing == null
                    || now - existing.firstFailureMs() >= WINDOW_MS
                    || (existing.lockedUntilMs() > 0 && now >= existing.lockedUntilMs())) {
                return new Attempts(1, now, 0);
            }
            int failures = existing.failures() + 1;
            long lockedUntil = failures >= MAX_FAILURES ? now + LOCKOUT_MS : existing.lockedUntilMs();
            return new Attempts(failures, existing.firstFailureMs(), lockedUntil);
        });

        // Emitted OUTSIDE the compute lambda on purpose: ConcurrentHashMap holds a
        // bin lock for the duration of that function, and doing anything slow (or
        // anything that might touch the map again) inside it is how a hash map
        // deadlocks.
        //
        // The count is exactly MAX_FAILURES on the attempt that engages the lock,
        // and the controller stops calling this while locked — so this fires once
        // per lockout, not once per subsequent attempt.
        if (after != null && after.failures() == MAX_FAILURES) {
            events.event("auth.lockout.engaged")
                    .with("user", username)
                    .with("failures", MAX_FAILURES)
                    .with("minutes", LOCKOUT_MS / 60_000L)
                    .alert("auth.lockout:" + key(username), Alert.Severity.WARNING,
                            "an account was locked after " + MAX_FAILURES + " failed logins");
        }
    }

    /**
     * Clear the account's counter after a correct password. Does nothing while a
     * lockout is active, so guessing the password during the penalty does not end
     * it early.
     */
    public void recordSuccess(String username) {
        attempts.computeIfPresent(key(username), (k, existing) ->
                now() < existing.lockedUntilMs() ? existing : null);
    }

    private void evictIfCrowded(long now) {
        if (attempts.size() <= MAX_TRACKED_ACCOUNTS) return;
        attempts.entrySet().removeIf(e -> {
            Attempts a = e.getValue();
            return now >= a.lockedUntilMs() && now - a.firstFailureMs() >= WINDOW_MS;
        });
    }

    private String key(String username) {
        return username == null ? "" : username.trim().toLowerCase(Locale.ROOT);
    }

    private long now() {
        return System.currentTimeMillis();
    }
}
