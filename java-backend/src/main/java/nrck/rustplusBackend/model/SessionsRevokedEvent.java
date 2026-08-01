package nrck.rustplusBackend.model;

import lombok.Getter;
import org.springframework.context.ApplicationEvent;

/**
 * An account's tokens were just invalidated (logout-everywhere, admin revoke, or
 * a ban). HTTP needs no help with this — the next request re-reads the account
 * and 401s — but an open websocket was authenticated once at its handshake and
 * never again, so it has to be told.
 *
 * <p>An event rather than a direct call because the closing lives in
 * {@code RustPlusEventHandler} (it owns the session map), and that handler already
 * depends on the dashboard stream, which depends on this service's repositories.
 * Publishing keeps that a one-way street.
 */
@Getter
public class SessionsRevokedEvent extends ApplicationEvent {

    private final String username;
    private final String reason;

    public SessionsRevokedEvent(Object source, String username, String reason) {
        super(source);
        this.username = username;
        this.reason = reason;
    }
}
