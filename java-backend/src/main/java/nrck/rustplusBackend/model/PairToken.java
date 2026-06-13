package nrck.rustplusBackend.model;

import lombok.AllArgsConstructor;
import lombok.Getter;
import lombok.NoArgsConstructor;
import lombok.Setter;
import org.springframework.data.annotation.Id;
import org.springframework.data.mongodb.core.index.Indexed;
import org.springframework.data.mongodb.core.mapping.Document;

import java.util.Date;

// One-time Discord-pairing token. Issued from the dashboard for the logged-in
// user; `!pair <token>` in Discord consumes it (links the Discord id to that user and
// deletes the token, so replays fail). TTL-indexed so stale tokens self-clean.
@Setter @Getter
@AllArgsConstructor
@NoArgsConstructor
@Document(collection = "pair_tokens")
public class PairToken {

    @Id
    String id;

    @Indexed(unique = true)
    String token;

    String userId;

    @Indexed(expireAfter = "0")
    private Date expiresAt;
}
