package nrck.rustplusBackend.repo;

import nrck.rustplusBackend.model.RustPlusCredentials;
import org.springframework.data.mongodb.repository.MongoRepository;

public interface RustPlusCredentialsRepository extends MongoRepository<RustPlusCredentials, String> {
}
