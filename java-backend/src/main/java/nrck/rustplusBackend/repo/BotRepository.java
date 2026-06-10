package nrck.rustplusBackend.repo;

import nrck.rustplusBackend.model.RustPlusBot;
import org.springframework.data.mongodb.repository.MongoRepository;

import java.util.List;


public interface BotRepository extends MongoRepository<RustPlusBot, String> {

    List<RustPlusBot> findByOwnerId(String ownerId);

    List<RustPlusBot> findByAllowedUsersContaining(String userId);

}
