package nrck.rustplusBackend.model;

import lombok.AllArgsConstructor;
import lombok.Getter;
import lombok.NoArgsConstructor;
import lombok.Setter;
import org.springframework.data.annotation.Id;
import org.springframework.data.mongodb.core.index.CompoundIndex;
import org.springframework.data.mongodb.core.index.Indexed;
import org.springframework.data.mongodb.core.mapping.Document;

/**
 * A pending friend request, from one account to another. Unique per direction
 * so double-clicking "add" cannot queue two; the reverse direction is handled
 * in FriendService (a request meeting its own mirror becomes an accept).
 */
@Getter @Setter
@AllArgsConstructor
@NoArgsConstructor
@Document(collection = "friend_requests")
@CompoundIndex(name = "from_to_unique", def = "{'fromUserId': 1, 'toUserId': 1}", unique = true)
public class FriendRequest {
    @Id
    String id;
    String fromUserId;
    @Indexed
    String toUserId;
    long createdAt;

    public FriendRequest(String fromUserId, String toUserId, long createdAt) {
        this.fromUserId = fromUserId;
        this.toUserId = toUserId;
        this.createdAt = createdAt;
    }
}
