package nrck.rustplusBackend.repo;

import nrck.rustplusBackend.model.Friendship;
import org.springframework.data.mongodb.repository.MongoRepository;

import java.util.List;
import java.util.Optional;

public interface FriendshipRepository extends MongoRepository<Friendship, String> {

    // The pair is stored canonically ordered (see Friendship's constructor), so
    // callers pass Friendship.lo/hi and one query answers either direction.
    Optional<Friendship> findByUserAAndUserB(String userA, String userB);

    boolean existsByUserAAndUserB(String userA, String userB);

    // Every friendship one user participates in (either slot).
    List<Friendship> findByUserAOrUserB(String userA, String userB);

    void deleteByUserAOrUserB(String userA, String userB);
}
