package nrck.rustplusBackend.service;

import nrck.rustplusBackend.observability.EventLog;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Plain unit test — no Spring context, the service holds only in-memory counters.
 * The time-based expiries (window roll-over, lockout release) are not covered
 * here because asserting them would mean sleeping for minutes; what is covered is
 * the part an attacker interacts with.
 */
class LoginAttemptServiceTest {

    private static final int MAX_FAILURES = 10;

    @Test
    void locksOnlyAfterTheThresholdIsReached() {
        LoginAttemptService service = new LoginAttemptService(new EventLog());

        for (int i = 0; i < MAX_FAILURES - 1; i++) {
            service.recordFailure("victim");
            assertFalse(service.isLocked("victim"), "locked early after " + (i + 1) + " failures");
        }

        service.recordFailure("victim");
        assertTrue(service.isLocked("victim"), "should lock on the " + MAX_FAILURES + "th failure");
        assertTrue(service.retryAfterSeconds("victim") > 0, "a locked account needs a Retry-After");
    }

    @Test
    void caseVariantsShareOneBudget() {
        LoginAttemptService service = new LoginAttemptService(new EventLog());

        for (int i = 0; i < MAX_FAILURES; i++) {
            // Alternating case must not buy a fresh allowance — it is the same account.
            service.recordFailure(i % 2 == 0 ? "Victim" : "vICTIM");
        }

        assertTrue(service.isLocked("victim"));
        assertTrue(service.isLocked("  VICTIM  "), "keys are trimmed and lowercased");
    }

    @Test
    void accountsAreTrackedIndependently() {
        LoginAttemptService service = new LoginAttemptService(new EventLog());

        for (int i = 0; i < MAX_FAILURES; i++) {
            service.recordFailure("victim");
        }

        assertTrue(service.isLocked("victim"));
        assertFalse(service.isLocked("bystander"), "one account's lockout must not spill onto another");
    }

    @Test
    void successClearsTheCounterButDoesNotEndAnActiveLockout() {
        LoginAttemptService service = new LoginAttemptService(new EventLog());

        for (int i = 0; i < MAX_FAILURES - 1; i++) {
            service.recordFailure("victim");
        }
        service.recordSuccess("victim");

        // Counter reset: the next batch has to reach the threshold on its own.
        for (int i = 0; i < MAX_FAILURES - 1; i++) {
            service.recordFailure("victim");
        }
        assertFalse(service.isLocked("victim"), "a correct password should have cleared the earlier failures");

        service.recordFailure("victim");
        assertTrue(service.isLocked("victim"));

        // Guessing it right mid-penalty must not release the lock early, or the
        // lockout would end the moment the attacker succeeded.
        service.recordSuccess("victim");
        assertTrue(service.isLocked("victim"), "an active lockout must survive a correct password");
    }
}
