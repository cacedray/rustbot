package nrck.rustplusBackend.repo;

import nrck.rustplusBackend.model.RustPlusBot;
import org.springframework.data.mongodb.repository.MongoRepository;


public interface BotRepository extends MongoRepository<RustPlusBot, String> {



}
