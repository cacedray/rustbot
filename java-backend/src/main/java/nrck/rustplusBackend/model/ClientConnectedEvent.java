package nrck.rustplusBackend.model;

import lombok.Getter;
import org.springframework.context.ApplicationEvent;
import org.springframework.web.socket.WebSocketSession;

@Getter
public class ClientConnectedEvent extends ApplicationEvent {

    private final WebSocketSession session;

    // The account the socket authenticated as. Carried on the event so the
    // listener can push that ONE user's bot list: it used to rebuild and send
    // to every connected user, which made a per-socket "refresh" frame cost
    // work proportional to the whole fleet.
    private final String username;

    public ClientConnectedEvent(Object source, WebSocketSession session, String username) {
        super(source);
        this.session = session;
        this.username = username;
    }

}
