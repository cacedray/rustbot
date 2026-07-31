package nrck.rustplusBackend.service;

import nrck.rustplusBackend.model.RustPlusBot;
import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;

/**
 * Who gives up their slot when an account at its running limit pairs another
 * server. The rule is "hibernating first, then the oldest start" — everything
 * here is about the cases where those two disagree.
 */
class RunningBotQuotaTest {

    private static final long NOW = 1_800_000_000_000L;
    private static final long HOUR = 60 * 60 * 1000L;

    private static RustPlusBot bot(String id, Long startedAt, Long lastTeamOnlineAt) {
        RustPlusBot bot = new RustPlusBot();
        bot.setId(id);
        bot.setLastStartedAt(startedAt);
        bot.setLastTeamOnlineAt(lastTeamOnlineAt);
        return bot;
    }

    private static String victim(List<RustPlusBot> running) {
        return RunningBotQuota.evictionCandidate(running, NOW).map(RustPlusBot::getId).orElse(null);
    }

    @Test
    void aHibernatingBotGivesWayEvenWhenItIsTheNewest() {
        List<RustPlusBot> running = List.of(
                bot("old", NOW - 200 * HOUR, NOW - HOUR),          // running longest, team is playing
                bot("mid", NOW - 100 * HOUR, NOW - 2 * HOUR),
                bot("new", NOW - HOUR, NOW - 30 * HOUR));          // started an hour ago, asleep

        assertEquals("new", victim(running));
    }

    @Test
    void withNoOneAsleepTheOldestStartLoses() {
        List<RustPlusBot> running = List.of(
                bot("b", NOW - 5 * HOUR, NOW - HOUR),
                bot("a", NOW - 50 * HOUR, NOW - HOUR),
                bot("c", NOW - 2 * HOUR, NOW));

        assertEquals("a", victim(running));
    }

    /** Two asleep: age still decides between them, never a non-hibernating bot. */
    @Test
    void amongHibernatingBotsTheOldestStartLoses() {
        List<RustPlusBot> running = List.of(
                bot("awake", NOW - 500 * HOUR, NOW),
                bot("sleepy-new", NOW - 3 * HOUR, NOW - 40 * HOUR),
                bot("sleepy-old", NOW - 90 * HOUR, NOW - 25 * HOUR));

        assertEquals("sleepy-old", victim(running));
    }

    /**
     * Exactly at the 24h threshold counts as asleep — same boundary as node-bot's
     * hibernation.js, which is what actually put the bot to sleep.
     */
    @Test
    void theThresholdItselfIsHibernating() {
        assertTrue(RunningBotQuota.isHibernating(bot("x", null, NOW - RunningBotQuota.HIBERNATE_AFTER_MS), NOW));
        assertFalse(RunningBotQuota.isHibernating(bot("x", null, NOW - RunningBotQuota.HIBERNATE_AFTER_MS + 1), NOW));
    }

    /**
     * No stamp is "unknown", not "asleep": a bot whose team has never been seen
     * online must not be evicted ahead of one that provably stopped playing.
     */
    @Test
    void aMissingTeamStampIsNotHibernation() {
        assertFalse(RunningBotQuota.isHibernating(bot("x", null, null), NOW));
        assertFalse(RunningBotQuota.isHibernating(bot("x", null, 0L), NOW));

        List<RustPlusBot> running = List.of(
                bot("unknown", NOW - HOUR, null),
                bot("asleep", NOW - 2 * HOUR, NOW - 48 * HOUR));

        assertEquals("asleep", victim(running));
    }

    /** Documents predating lastStartedAt have been running at least since that deploy. */
    @Test
    void aMissingStartStampSortsOldest() {
        List<RustPlusBot> running = List.of(
                bot("stamped", NOW - 300 * HOUR, NOW),
                bot("legacy", null, NOW));

        assertEquals("legacy", victim(running));
    }

    /** Identical bots must still resolve to one deterministic answer, not a coin flip. */
    @Test
    void tiesBreakOnBotIdAndAnEmptyListPicksNobody() {
        List<RustPlusBot> tied = List.of(
                bot("bbb", NOW - HOUR, NOW),
                bot("aaa", NOW - HOUR, NOW));

        assertEquals("aaa", victim(tied));
        assertEquals(Optional.empty(), RunningBotQuota.evictionCandidate(List.of(), NOW));
    }
}
