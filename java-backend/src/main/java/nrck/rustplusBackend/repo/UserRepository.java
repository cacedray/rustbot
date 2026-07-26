package nrck.rustplusBackend.repo;

import nrck.rustplusBackend.model.User;
import org.springframework.data.mongodb.repository.MongoRepository;

import java.util.Optional;

public interface UserRepository extends MongoRepository<User, String> {

    Optional<User> findByUsername(String username);

    Optional<User> findByDiscordId(String discordId);

    Optional<User> findBySteamId(String steamId);

    boolean existsByUsername(String username);
}
