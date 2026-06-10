package nrck.rustplusBackend.repo;

import nrck.rustplusBackend.model.RegisterToken;
import org.springframework.data.mongodb.repository.MongoRepository;

public interface RegisterTokenRepository extends MongoRepository<RegisterToken, String> {

    boolean existsByToken(String token);

}
