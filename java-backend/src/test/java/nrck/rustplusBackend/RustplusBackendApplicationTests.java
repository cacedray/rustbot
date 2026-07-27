package nrck.rustplusBackend;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.boot.test.context.SpringBootTest;

/**
 * Full application-context boot. It needs a reachable MongoDB — Spring connects
 * during startup and {@code auto-index-creation} builds the indexes there — so
 * on a machine without a database it fails with a {@code MongoTimeoutException}.
 * It did that on every run for long enough that "one failure is normal" became
 * the way the suite was read, and a suite that is always red cannot report a
 * regression.
 *
 * <p>Conditional rather than deleted: it still runs wherever a database is
 * actually configured, which is the only place its answer means anything.
 *
 * <pre>
 *   MONGODB_URI=mongodb://localhost:27017/rustplusbot ./gradlew test
 * </pre>
 *
 * <p>Nothing runs it automatically today — there is no CI, and the deploy builds
 * with {@code bootJar -x test}. Worth wiring to a service container when that
 * changes.
 */
@SpringBootTest
@EnabledIfEnvironmentVariable(named = "MONGODB_URI", matches = ".+",
        disabledReason = "needs a live MongoDB - set MONGODB_URI to run it")
class RustplusBackendApplicationTests {

    @Test
    void contextLoads() {
    }

}
