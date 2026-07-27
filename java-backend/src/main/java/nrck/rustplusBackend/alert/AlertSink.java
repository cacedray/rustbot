package nrck.rustplusBackend.alert;

/**
 * Somewhere an alert can be delivered to.
 *
 * <p>Every implementation is a Spring bean; {@link AlertRouter} takes the whole
 * list, so adding a channel means adding one class and nothing else. That is the
 * entire reason this interface exists — the hard part of alerting was never the
 * plumbing, it is deciding where the message should go, and this keeps that
 * decision to one file whenever it gets made.
 *
 * <p><b>Contract for implementations:</b>
 * <ul>
 *   <li>{@link #deliver} is called on a background thread, never a request
 *       thread — so a slow HTTP POST cannot make a user's login hang.</li>
 *   <li>Throwing is allowed. The router catches, logs once, and carries on to
 *       the other sinks: a broken notification channel must not swallow the
 *       alerts going to the working ones.</li>
 *   <li>Delivery must not itself raise alerts, for the obvious reason.</li>
 * </ul>
 */
public interface AlertSink {

    /** Short name for logs, e.g. "log" or "webhook". */
    String name();

    /** Whether this sink is configured well enough to be worth calling. */
    default boolean enabled() {
        return true;
    }

    void deliver(Alert alert) throws Exception;
}
