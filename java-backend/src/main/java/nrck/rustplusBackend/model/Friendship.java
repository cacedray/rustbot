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
 * An accepted friendship. The pair is stored CANONICALLY ordered (userA is the
 * lexicographically smaller user id) so A-B and B-A cannot coexist and the
 * unique index actually enforces one friendship per pair.
 */
@Getter @Setter
@AllArgsConstructor
@NoArgsConstructor
@Document(collection = "friendships")
@CompoundIndex(name = "pair_unique", def = "{'userA': 1, 'userB': 1}", unique = true)
public class Friendship {
    @Id
    String id;
    String userA;
    @Indexed
    String userB;
    long createdAt;

    public Friendship(String oneUserId, String otherUserId, long createdAt) {
        this.userA = lo(oneUserId, otherUserId);
        this.userB = hi(oneUserId, otherUserId);
        this.createdAt = createdAt;
    }

    public static String lo(String a, String b) {
        return a.compareTo(b) <= 0 ? a : b;
    }

    public static String hi(String a, String b) {
        return a.compareTo(b) <= 0 ? b : a;
    }

    /** The other side of this friendship, given one side. */
    public String otherThan(String userId) {
        return userId.equals(userA) ? userB : userA;
    }
}
