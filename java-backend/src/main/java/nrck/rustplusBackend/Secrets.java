package nrck.rustplusBackend;

import java.nio.charset.StandardCharsets;
import java.util.Set;

/**
 * Startup guard for the HMAC secrets.
 *
 * <p>Both the JWT signing key and the registration-code key used to carry a
 * committed default in application.properties, so any deployment that forgot the
 * env var booted on a key published in this repo: anyone could mint an HS256
 * token for any username (including an admin) and compute unlimited invite codes
 * offline. There is no safe default for either — refuse to start instead.
 */
public final class Secrets {

    /** HS256 needs a 256-bit key, and the register HMAC is held to the same bar. */
    private static final int MIN_BYTES = 32;

    /**
     * The values that shipped as defaults before this guard existed. They are in
     * the git history for good, so treat them as burned even if someone pastes
     * one into a .env deliberately.
     */
    private static final Set<String> RETIRED = Set.of(
            "dev-only-change-me-jwt-signing-secret-min-32-bytes-long!!",
            "dev-only-change-me-registration-token-hmac-secret");

    private Secrets() {
    }

    public static String require(String propertyName, String envName, String value) {
        if (value == null || value.isBlank()) {
            throw new IllegalStateException(problem(propertyName, envName, "is not set"));
        }
        if (RETIRED.contains(value)) {
            throw new IllegalStateException(problem(propertyName, envName,
                    "is one of the placeholder keys that used to be committed in this repo, so it is public"));
        }
        int bytes = value.getBytes(StandardCharsets.UTF_8).length;
        if (bytes < MIN_BYTES) {
            throw new IllegalStateException(problem(propertyName, envName,
                    "is " + bytes + " bytes; at least " + MIN_BYTES + " are required"));
        }
        return value;
    }

    private static String problem(String propertyName, String envName, String what) {
        return "Refusing to start: " + propertyName + " (env " + envName + ") " + what
                + ". Generate a fresh key with `openssl rand -base64 48` and set " + envName
                + " in the deployment's .env — this key has no safe default.";
    }
}
