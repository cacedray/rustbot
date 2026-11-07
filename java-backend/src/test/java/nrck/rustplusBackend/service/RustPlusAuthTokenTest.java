package nrck.rustplusBackend.service;

import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.Base64;

import static org.junit.jupiter.api.Assertions.*;

/**
 * The token's claims decide which stored token a relay bot dials with and which
 * accounts the weekly refresh touches, so a wrong decode is a wrong account.
 * Shape measured 2026-11-06: {@code base64url(json).signature}, json
 * {@code {steamId, iss, exp, version}} in epoch seconds.
 */
class RustPlusAuthTokenTest {

    static final String STEAM = "76561198000000001";

    /** A token in the measured shape. Package-visible for the other relay tests. */
    static String token(String steamId, long issSec, long expSec) {
        String json = "{\"steamId\":\"" + steamId + "\",\"version\":0,\"iss\":" + issSec + ",\"exp\":" + expSec + "}";
        return Base64.getUrlEncoder().withoutPadding().encodeToString(json.getBytes(StandardCharsets.UTF_8))
                + ".c2lnbmF0dXJl";
    }

    /** A token issued {@code issuedDaysAgo} before {@code nowMs}, with the real 14-day lifetime. */
    static String tokenIssued(String steamId, long nowMs, double issuedDaysAgo) {
        long iss = (nowMs - (long) (issuedDaysAgo * 86_400_000L)) / 1000;
        return token(steamId, iss, iss + 14L * 86_400);
    }

    @Test
    void decodesTheMeasuredShape() {
        RustPlusAuthToken t = RustPlusAuthToken.decode(token(STEAM, 1_789_000_000L, 1_790_209_600L)).orElseThrow();
        assertEquals(STEAM, t.steamId());
        assertEquals(1_789_000_000_000L, t.issuedAtMs());
        assertEquals(1_790_209_600_000L, t.expiresAtMs());
        assertEquals(0, t.version());
    }

    /** SteamID64 is past 2^53; a numeric claim must still come back digit for digit. */
    @Test
    void aNumericSteamIdIsReadExactly() {
        String json = "{\"steamId\":76561198000000001,\"iss\":1,\"exp\":2}";
        String token = Base64.getUrlEncoder().encodeToString(json.getBytes(StandardCharsets.UTF_8)) + ".sig";
        assertEquals(STEAM, RustPlusAuthToken.steamIdOf(token));
    }

    @Test
    void paddingAndTheStandardAlphabetAreTolerated() {
        String json = "{\"steamId\":\"" + STEAM + "\",\"iss\":1,\"exp\":2,\"x\":\"??>>\"}";
        String std = Base64.getEncoder().encodeToString(json.getBytes(StandardCharsets.UTF_8));
        assertEquals(STEAM, RustPlusAuthToken.steamIdOf(std + ".sig"));
    }

    @Test
    void anythingElseDecodesToNothing() {
        assertTrue(RustPlusAuthToken.decode(null).isEmpty());
        assertTrue(RustPlusAuthToken.decode("").isEmpty());
        assertTrue(RustPlusAuthToken.decode("not-a-token").isEmpty());
        assertTrue(RustPlusAuthToken.decode(".sig").isEmpty());
        assertTrue(RustPlusAuthToken.decode(token(STEAM, 1, 2).split("\\.")[0] + ".").isEmpty());
        assertTrue(RustPlusAuthToken.decode("!!!.sig").isEmpty(), "not base64");
        String noSteam = Base64.getUrlEncoder().encodeToString("{\"iss\":1,\"exp\":2}".getBytes()) + ".sig";
        assertTrue(RustPlusAuthToken.decode(noSteam).isEmpty(), "no steamId, no owner to match");
        // A JWT-looking three-segment value is a different format: no guessing.
        assertTrue(RustPlusAuthToken.decode("aGVhZGVy." + token(STEAM, 1, 2)).isEmpty());
    }

    /**
     * The claims are unsigned as far as this backend can tell. A JSON object that
     * names steamId twice reads as one account to one parser and as the other to
     * the next, so it is no token at all. Same for content after the object.
     */
    @Test
    void duplicateKeysAndTrailingContentMakeATokenUnusable() {
        String dup = "{\"steamId\":\"76561198000000002\",\"steamId\":\"" + STEAM + "\",\"iss\":1,\"exp\":2}";
        assertTrue(RustPlusAuthToken.decode(encode(dup) + ".sig").isEmpty(), "steamId twice");
        String dupExp = "{\"steamId\":\"" + STEAM + "\",\"iss\":1,\"exp\":2,\"exp\":9999999999}";
        assertTrue(RustPlusAuthToken.decode(encode(dupExp) + ".sig").isEmpty(), "any key twice");
        String trailing = "{\"steamId\":\"" + STEAM + "\",\"iss\":1,\"exp\":2}{\"steamId\":\"x\"}";
        assertTrue(RustPlusAuthToken.decode(encode(trailing) + ".sig").isEmpty(), "a second object after the first");
        // the same claims without the duplicate still decode
        assertTrue(RustPlusAuthToken.decode(token(STEAM, 1, 2)).isPresent());
    }

    private static String encode(String json) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(json.getBytes(StandardCharsets.UTF_8));
    }

    @Test
    void validityIsByExpAndAMissingExpIsNeverValid() {
        RustPlusAuthToken t = RustPlusAuthToken.decode(token(STEAM, 1_000, 2_000)).orElseThrow();
        assertTrue(t.isValidAt(1_999_999));
        assertFalse(t.isValidAt(2_000_000));
        String noExp = Base64.getUrlEncoder().encodeToString(
                ("{\"steamId\":\"" + STEAM + "\",\"iss\":1}").getBytes()) + ".sig";
        assertFalse(RustPlusAuthToken.decode(noExp).orElseThrow().isValidAt(0));
    }

    /** A refusal applies to the token it was about, not to one issued after it (a re-link). */
    @Test
    void aRefusalOnlyAppliesToTheTokenItWasAbout() {
        RustPlusAuthToken t = RustPlusAuthToken.decode(token(STEAM, 1_000, 2_000)).orElseThrow();
        assertFalse(t.rejectedBy(null));
        assertTrue(t.rejectedBy(1_000_000L));
        assertTrue(t.rejectedBy(1_500_000L));
        assertFalse(t.rejectedBy(999_999L), "refused before this token existed");
    }
}
