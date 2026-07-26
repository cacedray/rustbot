package nrck.rustplusBackend.repo;

import nrck.rustplusBackend.model.RustPlusBot;
import org.springframework.data.mongodb.repository.MongoRepository;

import java.util.List;


public interface BotRepository extends MongoRepository<RustPlusBot, String> {

    List<RustPlusBot> findByOwnerId(String ownerId);

    List<RustPlusBot> findByAllowedUsersContaining(String userId);

    // Restart recovery: only the bots that should be running (beats scanning all).
    List<RustPlusBot> findByRunningTrue();

    // Per-user bot cap (app.max-bots-per-user) — a count, not a findByOwnerId().size(),
    // so the check doesn't drag every bot document back on each pairing.
    long countByOwnerId(String ownerId);

}
