package nrck.rustplusBackend.alert;

import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;

/**
 * These tests are all about the same thing: an alerting system is only worth
 * having if people still read it in a month. Everything here is a rule that
 * exists to stop it becoming noise.
 */
class AlertRouterTest {

    /** Records what it was handed, so a test can assert on delivery rather than on logs. */
    static class RecordingSink implements AlertSink {
        final List<Alert> delivered = new ArrayList<>();
        boolean broken = false;

        @Override public String name() { return "recording"; }

        @Override public void deliver(Alert alert) {
            if (broken) throw new IllegalStateException("this channel is down");
            synchronized (delivered) { delivered.add(alert); }
        }
    }

    /** Delivery is asynchronous by design; drain the queue rather than sleeping. */
    private static void settle(AlertRouter router) throws Exception {
        router.awaitDelivery();
    }

    @Test
    void repeatedRaisesOfTheSameConditionSendOnce() throws Exception {
        RecordingSink sink = new RecordingSink();
        AlertRouter router = new AlertRouter(List.of(sink));

        // The health monitor re-evaluates every 60s and will call this on every
        // pass for as long as the condition holds. Without dedup that is ~1,440
        // messages a day for ONE broken thing.
        for (int i = 0; i < 25; i++) {
            router.raise("node-bot.disconnected", Alert.Severity.CRITICAL, "down", "detail");
        }
        settle(router);

        assertEquals(1, sink.delivered.size());
        assertTrue(router.isActive("node-bot.disconnected"));
    }

    @Test
    void anEscalationInSeverityBreaksThroughTheDedup() throws Exception {
        RecordingSink sink = new RecordingSink();
        AlertRouter router = new AlertRouter(List.of(sink));

        router.raise("bots.down", Alert.Severity.WARNING, "some bots down", "3 of 9");
        // Getting worse is news even though the key is the same: "3 of 9 bots" and
        // "all 9 bots" are the same condition and very much not the same problem.
        router.raise("bots.down", Alert.Severity.CRITICAL, "every bot down", "9 of 9");
        settle(router);

        assertEquals(2, sink.delivered.size());
        assertEquals(Alert.Severity.CRITICAL, sink.delivered.get(1).severity());
    }

    @Test
    void clearingSendsARecoveryOnlyIfSomethingWasActuallyRaised() throws Exception {
        RecordingSink sink = new RecordingSink();
        AlertRouter router = new AlertRouter(List.of(sink));

        // The monitor calls clear() on every healthy pass — for conditions that
        // have never fired. Those must be silent, or a healthy system emits a
        // steady stream of "recovered" for things that were never broken.
        for (int i = 0; i < 10; i++) router.clear("mongo.unreachable");
        settle(router);
        assertEquals(0, sink.delivered.size());

        router.raise("mongo.unreachable", Alert.Severity.CRITICAL, "mongo down", "");
        router.clear("mongo.unreachable");
        settle(router);

        assertEquals(2, sink.delivered.size());
        assertTrue(sink.delivered.get(1).resolved());
        assertFalse(router.isActive("mongo.unreachable"));
    }

    @Test
    void aBrokenSinkDoesNotStopTheWorkingOnes() throws Exception {
        RecordingSink broken = new RecordingSink();
        broken.broken = true;
        RecordingSink working = new RecordingSink();
        AlertRouter router = new AlertRouter(List.of(broken, working));

        router.raise("k", Alert.Severity.WARNING, "t", "d");
        settle(router);

        // The failure is swallowed and logged; the alert still reached the channel
        // that works. A misconfigured webhook must not silence the log sink.
        assertEquals(1, working.delivered.size());
    }

    @Test
    void aDisabledSinkIsNeverCalled() throws Exception {
        RecordingSink sink = new RecordingSink() {
            @Override public boolean enabled() { return false; }
        };
        AlertRouter router = new AlertRouter(List.of(sink));

        router.raise("k", Alert.Severity.CRITICAL, "t", "d");
        settle(router);

        assertEquals(0, sink.delivered.size());
    }

    @Test
    void theActiveTableIsBoundedSoAnAlertLoopCannotEatMemory() {
        AlertRouter router = new AlertRouter(List.of(new RecordingSink()));
        for (int i = 0; i < AlertRouter.MAX_ACTIVE + 500; i++) {
            router.raise("key-" + i, Alert.Severity.WARNING, "t", "d");
        }
        assertEquals(AlertRouter.MAX_ACTIVE, router.active().size());
    }

    @Test
    void historyIsKeptForTheAdminPanelAndAlsoBounded() {
        AlertRouter router = new AlertRouter(List.of(new RecordingSink()));
        for (int i = 0; i < AlertRouter.HISTORY_SIZE + 40; i++) {
            router.raise("key-" + i, Alert.Severity.INFO, "t", "d");
        }
        assertEquals(AlertRouter.HISTORY_SIZE, router.history().size());
    }

    @Test
    void statusDescribesWhereAlertsWouldActuallyGo() {
        AlertRouter router = new AlertRouter(List.of(new RecordingSink()));
        var status = router.status();
        assertTrue(status.containsKey("sinks"));
        assertEquals(0, status.get("activeCount"));
    }

    @Test
    void oneLineIsReadableOnAPhone() {
        AlertRouter router = new AlertRouter(List.of());
        router.raise("fcm.listeners.down", Alert.Severity.CRITICAL,
                "no Rust+ push listeners are running", "expected 6, live 0");
        Alert alert = router.active().get(0);
        assertEquals("[CRITICAL] fcm.listeners.down - no Rust+ push listeners are running "
                + "| expected 6, live 0", alert.oneLine());
    }
}
