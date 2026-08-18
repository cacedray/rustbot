package nrck.rustplusBackend.model;

import org.springframework.context.ApplicationEvent;

/**
 * A bot's live team MEMBERSHIP changed (node-bot roster push). The dashboard
 * stream listens and immediately re-checks that bot's subscribers, so a
 * wipe-auth viewer who left the team loses the live view now rather than on
 * the ~30s sweep. Sticky friend/trust/admin shares stay. An event (not a
 * direct call) because RustPlusService must not depend on
 * DashboardStreamService — that would close the existing bean cycle.
 */
public class BotRosterChangedEvent extends ApplicationEvent {

    private final String botId;

    public BotRosterChangedEvent(Object source, String botId) {
        super(source);
        this.botId = botId;
    }

    public String getBotId() {
        return botId;
    }
}
