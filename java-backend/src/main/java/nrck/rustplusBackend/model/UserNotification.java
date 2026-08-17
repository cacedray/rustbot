package nrck.rustplusBackend.model;

import lombok.AllArgsConstructor;
import lombok.Getter;
import lombok.NoArgsConstructor;
import lombok.Setter;
import org.springframework.data.annotation.Id;
import org.springframework.data.mongodb.core.index.Indexed;
import org.springframework.data.mongodb.core.mapping.Document;

import java.util.HashMap;

/**
 * One row in a user's notification inbox (the header bell). kind is an open
 * enum — "friend_request" and "friend_accepted" today, with room for more.
 * payload carries the small display facts (usernames), never secrets.
 */
@Getter @Setter
@AllArgsConstructor
@NoArgsConstructor
@Document(collection = "notifications")
public class UserNotification {
    @Id
    String id;
    @Indexed
    String userId;
    String kind;
    HashMap<String, String> payload;
    boolean read;
    long createdAt;

    public UserNotification(String userId, String kind, HashMap<String, String> payload, long createdAt) {
        this.userId = userId;
        this.kind = kind;
        this.payload = payload;
        this.read = false;
        this.createdAt = createdAt;
    }
}
