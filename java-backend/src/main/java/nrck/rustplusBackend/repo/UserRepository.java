package nrck.rustplusBackend.repo;

import nrck.rustplusBackend.model.User;
import org.springframework.data.mongodb.repository.MongoRepository;
import org.springframework.data.mongodb.repository.Query;

import java.util.Collection;
import java.util.List;
import java.util.Optional;

public interface UserRepository extends MongoRepository<User, String> {

    Optional<User> findByUsername(String username);

    Optional<User> findByDiscordId(String discordId);

    Optional<User> findBySteamId(String steamId);

    // Standing-list resolution (friends & roles): officer steamIds -> their
    // linked Discord ids in one $in query, and team-roster diffs -> the
    // accounts behind them.
    List<User> findBySteamIdIn(Collection<String> steamIds);

    // Whose standing list carries this steamId as officer — the accounts whose
    // running bots need a fresh authState push when this user links Discord.
    List<User> findByOfficerSteamIdsContaining(String steamId);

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

    // A countOptedInFcmListeners() used to live here, for stacks that may not
    // auto-start listeners. It was the wrong question: on such a stack a manual
    // opt-in is deliberately NOT restored after a restart, so counting opted-in
    // users made the health monitor alert on the resting state. Those stacks now
    // expect zero (see HealthMonitor.checkFcm).
}
