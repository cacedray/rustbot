package nrck.rustplusBackend.model;

import lombok.Data;
import org.springframework.data.annotation.Id;
import org.springframework.data.mongodb.core.mapping.Document;

/**
 * The persisted state of node-bot's relay gate (the dead switch,
 * docs/rustplus-relay.md section 4): one document, {@code _id: "relayGate"}, in
 * {@code system_state}. Present only while the gate is tripped; a re-arm deletes
 * it.
 *
 * <p>It lives here rather than in node-bot's memory so that a trip survives a
 * node-bot restart: node reads it first thing on boot, and while it cannot, it
 * starts closed.
 */
@Data
@Document(collection = "system_state")
public class RelayGateState {

    public static final String ID = "relayGate";

    @Id
    String id;
    boolean tripped;
    /** Operator English from node-bot ("429 from 2 bots in 15 min") or the admin who tripped it. */
    String reason;
    /** Epoch ms of the trip that closed the gate; kept across repeated trip reports. */
    Long since;
    /** node-bot's evidence list as it sent it (the refusals that tripped the gate). */
    Object events;
}
