package nrck.rustplusBackend.service;

import nrck.rustplusBackend.model.RustPlusBot;

import java.util.Comparator;
import java.util.List;
import java.util.Optional;

/**
 * Which running bot gives up its slot when an account is at its concurrent-running
 * limit and a NEW PAIRING needs one.
 *
 * <p>A pairing is a person standing in a Rust server expecting that bot to appear,
 * so the limit evicts rather than refuses there (the dashboard's start button is
 * the opposite: it refuses and names the fix, because someone at a dashboard can
 * see all their bots and choose). This class only picks the victim.
 *
 * <p>Order: <b>hibernating first, then the oldest start.</b> A hibernating bot has
 * had no teammate online for 24h, so its team is provably not playing and losing it
 * costs nobody anything in the moment; only when none is asleep does age decide.
 *
 * <p>Pure and static so the choice is unit-testable without Mongo, a node-bot or a
 * Spring context.
 */
public final class RunningBotQuota {

    /**
     * Mirrors {@code HIBERNATE_AFTER_MS} in node-bot's {@code rustplus/hibernation.js}.
     * The node owns the real state machine (it also announces the sleep in team chat);
     * this backend re-derives the verdict from the stamp the node persists on the bot
     * document, which costs nothing. Asking the node instead would put a blocking HTTP
     * call on the pairing path for an answer that is already in Mongo.
     */
    static final long HIBERNATE_AFTER_MS = 24L * 60 * 60 * 1000;

    private RunningBotQuota() {
    }

    /**
     * Is this bot asleep? Derived from {@code lastTeamOnlineAt}, which the node-bot
     * pushes on a 30-min heartbeat while anyone is online plus once when the last
     * teammate leaves, so a bot with a live team can never look hibernating here.
     *
     * <p>No stamp at all (legacy document, or a bot whose team has never been seen
     * online) reads as NOT hibernating: unknown is not the same as asleep, and the
     * age rule below still covers it.
     */
    public static boolean isHibernating(RustPlusBot bot, long now) {
        Long last = bot.getLastTeamOnlineAt();
        return last != null && last > 0 && now - last >= HIBERNATE_AFTER_MS;
    }

    /**
     * The bot to stop, out of the ones already running for this owner. Empty only
     * when the list is empty.
     *
     * <p>A missing {@code lastStartedAt} sorts oldest: those documents predate the
     * field, so they have been running at least since the deploy that added it.
     * Bot id is the final tiebreak, purely so the choice is deterministic.
     */
    public static Optional<RustPlusBot> evictionCandidate(List<RustPlusBot> running, long now) {
        return running.stream().min(
                Comparator.comparingInt((RustPlusBot bot) -> isHibernating(bot, now) ? 0 : 1)
                        .thenComparingLong(RunningBotQuota::startedAt)
                        .thenComparing(RustPlusBot::getId, Comparator.nullsLast(Comparator.naturalOrder())));
    }

    private static long startedAt(RustPlusBot bot) {
        Long at = bot.getLastStartedAt();
        return at == null ? Long.MIN_VALUE : at;
    }
}
