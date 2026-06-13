package nrck.rustplusBackend.repo;

import nrck.rustplusBackend.model.PairToken;
import org.springframework.data.mongodb.repository.MongoRepository;

import java.util.Optional;

public interface PairTokenRepository extends MongoRepository<PairToken, String> {

    Optional<PairToken> findByToken(String token);

}
