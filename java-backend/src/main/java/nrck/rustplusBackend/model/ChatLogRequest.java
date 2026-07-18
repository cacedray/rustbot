package nrck.rustplusBackend.model;

import lombok.AllArgsConstructor;
import lombok.Getter;
import lombok.NoArgsConstructor;
import lombok.Setter;

// Chat-log line as sent by the node-bot. Carries no timestamps on purpose:
// createdAt/expiresAt are stamped server-side so rows can't be back/forward-dated.
@Getter @Setter
@AllArgsConstructor
@NoArgsConstructor
public class ChatLogRequest {
    String kind;
    String sender;
    String steamId;
    String message;
}
