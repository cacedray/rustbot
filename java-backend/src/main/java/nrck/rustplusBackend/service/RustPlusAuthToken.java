package nrck.rustplusBackend.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.Optional;

/**
 * The claims of a Rust+ (Steam companion) auth token, decoded locally.
 *
 * <p>Format, measured 2026-11-06 (docs/rustplus-relay.md section 2): two
 * segments, {@code base64url(json).signature}, json
 * {@code {steamId, iss, exp, version}} with {@code iss}/{@code exp} in epoch
 * seconds and a lifetime of exactly 14 days. The signature is Facepunch's and is
 * NOT verified here: nothing in this backend trusts a claim for authorization.
 * They answer bookkeeping questions only: which Steam account a stored token
 * belongs to (the relay needs the token of the bot's own {@code steam}), whether
 * it is expired, and when it was issued (the weekly refresh clock).
 *
 * <p>Pure and side-effect free. It never logs, and neither may any caller: the
 * token speaks for the user's Steam account for two weeks.
 */
public record RustPlusAuthToken(String steamId, Long issuedAtSec, Long expiresAtSec, Integer version) {

    /**
     * Strict on purpose. The claims are unsigned as far as this backend can tell,
     * so the parse must not be the place where two readers can disagree: a JSON
     * object with {@code steamId} twice is read as the LAST value by Jackson and as
     * the first by some other parsers, which is exactly how a token can claim one
     * account to one check and another to the next. Duplicate keys and trailing
     * content after the object make the token unusable.
     */
    private static final ObjectMapper MAPPER = com.fasterxml.jackson.databind.json.JsonMapper.builder()
            .enable(com.fasterxml.jackson.core.StreamReadFeature.STRICT_DUPLICATE_DETECTION)
            .enable(com.fasterxml.jackson.databind.DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY)
            .enable(com.fasterxml.jackson.databind.DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .build();

    /**
     * @return the claims, or empty for anything that is not a two-segment token
     *         whose first segment is base64url JSON carrying a steamId.
     */
    public static Optional<RustPlusAuthToken> decode(String token) {
        if (token == null) return Optional.empty();
        String trimmed = token.trim();
        int dot = trimmed.indexOf('.');
        // Exactly two segments, both non-empty. A three-segment JWT-looking value
        // is a different format and guessing which segment holds the claims is
        // how a wrong steamId would get matched.
        if (dot <= 0 || dot == trimmed.length() - 1 || trimmed.indexOf('.', dot + 1) >= 0) {
            return Optional.empty();
        }
        String payload = trimmed.substring(0, dot)
                // Lenient about the alphabet and the padding, strict about the
                // structure: some encoders emit standard base64 or keep the '='.
                .replace('+', '-').replace('/', '_').replace("=", "");
        try {
            byte[] json = Base64.getUrlDecoder().decode(payload);
            JsonNode claims = MAPPER.readTree(new String(json, StandardCharsets.UTF_8));
            if (claims == null || !claims.isObject()) return Optional.empty();
            // steamId may arrive as a JSON string or a number. SteamID64 is past
            // 2^53, but Jackson reads integers exactly, so asText() is lossless.
            JsonNode steam = claims.get("steamId");
            String steamId = steam == null || steam.isNull() ? null : steam.asText().trim();
            if (steamId == null || steamId.isEmpty()) return Optional.empty();
            return Optional.of(new RustPlusAuthToken(steamId,
                    epochSeconds(claims.get("iss")),
                    epochSeconds(claims.get("exp")),
                    claims.hasNonNull("version") && claims.get("version").canConvertToInt()
                            ? claims.get("version").asInt() : null));
        } catch (IllegalArgumentException | java.io.IOException e) {
            return Optional.empty();
        }
    }

    /** The steamId claim, or null when the token does not decode. */
    public static String steamIdOf(String token) {
        return decode(token).map(RustPlusAuthToken::steamId).orElse(null);
    }

    private static Long epochSeconds(JsonNode node) {
        if (node == null || node.isNull()) return null;
        if (node.isNumber()) return node.asLong();
        if (node.isTextual()) {
            try {
                return Long.parseLong(node.asText().trim());
            } catch (NumberFormatException e) {
                return null;
            }
        }
        return null;
    }

    public Long issuedAtMs() {
        return issuedAtSec == null ? null : issuedAtSec * 1000L;
    }

    public Long expiresAtMs() {
        return expiresAtSec == null ? null : expiresAtSec * 1000L;
    }

    /**
     * Still valid at {@code nowMs}. A token without an {@code exp} claim counts as
     * NOT valid: "we don't know" must never be what puts a token on the wire.
     */
    public boolean isValidAt(long nowMs) {
        Long exp = expiresAtMs();
        return exp != null && exp > nowMs;
    }

    /**
     * Whether a refusal stamped at {@code rejectedAtMs} applies to THIS token:
     * true when the refusal is not older than the token itself. A token issued
     * after the refusal (a re-link) is a different token and starts clean.
     */
    public boolean rejectedBy(Long rejectedAtMs) {
        if (rejectedAtMs == null) return false;
        Long iss = issuedAtMs();
        return iss == null || rejectedAtMs >= iss;
    }
}
