package nrck.rustplusBackend.repo;

import nrck.rustplusBackend.model.User;
import org.springframework.data.mongodb.repository.MongoRepository;
import org.springframework.data.mongodb.repository.Query;

import java.util.Optional;

public interface UserRepository extends MongoRepository<User, String> {

    Optional<User> findByUsername(String username);

    Optional<User> findByDiscordId(String discordId);

    Optional<User> findBySteamId(String steamId);

    boolean existsByUsername(String username);

    /**
     * How many users SHOULD have a live Rust+ push listener right now: everyone
     * who has linked credentials and has not turned listening off.
     *
     * <p>The health monitor compares this against how many are actually running.
     * That difference is the only thing that was wrong during the two-day push
     * outage — nothing else in the system looked unhealthy.
     *
     * <p>{@code fcmListening} is null for accounts that predate the flag and
     * means "on" (see {@link User#wantsFcmListener()}), so the criterion is
     * {@code != false} rather than {@code == true}. A count, not a findAll: at a
     * thousand users this runs every minute.
     */
    @Query(value = "{ 'credId': { $ne: null }, 'fcmListening': { $ne: false } }", count = true)
    long countExpectedFcmListeners();

    /**
     * The same count for a stack where an unset flag means OFF
     * ({@code app.fcm-listen-by-default=false}, i.e. test). Only an explicit
     * true counts there. Without this the health check would expect a listener
     * for every linked user and alert "listeners down" forever on a stack whose
     * listeners are off on purpose.
     */
    @Query(value = "{ 'credId': { $ne: null }, 'fcmListening': true }", count = true)
    long countOptedInFcmListeners();
}
