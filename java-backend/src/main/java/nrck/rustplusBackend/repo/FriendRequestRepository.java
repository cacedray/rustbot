package nrck.rustplusBackend.repo;

import nrck.rustplusBackend.model.FriendRequest;
import org.springframework.data.mongodb.repository.MongoRepository;

import java.util.List;
import java.util.Optional;

public interface FriendRequestRepository extends MongoRepository<FriendRequest, String> {

    Optional<FriendRequest> findByFromUserIdAndToUserId(String fromUserId, String toUserId);

    List<FriendRequest> findByToUserId(String toUserId);

    // Account deletion: both directions in one sweep.
    void deleteByFromUserIdOrToUserId(String fromUserId, String toUserId);
}
