package nrck.rustplusBackend.service;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.*;

/**
 * The Steam login had no test file at all until this one, and the hole it
 * covers was a full account takeover: {@code verifyAssertion} replayed the
 * parameters to Steam and treated {@code is_valid:true} as sufficient. It is
 * not — it means "Steam signed this", never "Steam signed this for us". Any
 * site with a "Sign in through Steam" button could hand us the assertion its
 * own visitor produced and receive a session for that person's account.
 *
 * <p>Every rejection below happens BEFORE the network call, which is why the
 * fake {@link #checkAuthentication} also counts its invocations: a check that
 * only rejects after asking Steam would still be leaking budget and latency to
 * anyone who wanted to spray assertions at us.
 */
class SteamAuthServiceTest {

    private static final String ORIGIN = "https://rustbot.ccdray.com";
    private static final String STEAM_ID = "76561198000000001";
    private static final String CLAIMED = "https://steamcommunity.com/openid/id/" + STEAM_ID;

    /** Steam's answer, stubbed. Counts calls so we can assert we never asked. */
    private static class FakeSteam extends SteamAuthService {
        final AtomicInteger asked = new AtomicInteger();
        boolean answer = true;

        FakeSteam() {
            // The production default origin policy.
            super("^https?://(localhost|127\\.0\\.0\\.1|\\[::1]|10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}"
                    + "|192\\.168\\.\\d{1,3}\\.\\d{1,3}|172\\.(1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3}"
                    + "|[A-Za-z0-9-]+|rustbot\\.ccdray\\.com|home\\.example\\.net)(:\\d+)?$");
        }

        @Override
        boolean checkAuthentication(String formBody) {
            asked.incrementAndGet();
            return answer;
        }
    }

    private FakeSteam steam;

    @BeforeEach
    void setUp() {
        steam = new FakeSteam();
    }

    /** A genuine assertion, as Steam sends it back to our own callback. */
    private Map<String, String[]> assertion() {
        Map<String, String[]> p = new HashMap<>();
        p.put("openid.mode", new String[]{"id_res"});
        p.put("openid.claimed_id", new String[]{CLAIMED});
        p.put("openid.identity", new String[]{CLAIMED});
        p.put("openid.op_endpoint", new String[]{SteamAuthService.STEAM_OPENID_ENDPOINT});
        p.put("openid.return_to", new String[]{steam.returnToFor(ORIGIN)});
        p.put("openid.response_nonce", new String[]{nonceAt(Instant.now())});
        p.put("openid.sig", new String[]{"whatever-steam-signed"});
        return p;
    }

    /** Steam's nonce shape: an ISO-8601 second-precision stamp plus random tail. */
    private static String nonceAt(Instant when) {
        return when.truncatedTo(ChronoUnit.SECONDS) + "abc123XYZ";
    }

    private String verify(Map<String, String[]> params) {
        return steam.verifyAssertion(params, steam.returnToFor(ORIGIN));
    }

    // ---- the happy path still works -------------------------------------

    @Test
    void genuineAssertionForThisSiteLogsIn() {
        assertEquals(STEAM_ID, verify(assertion()));
        assertEquals(1, steam.asked.get());
    }

    @Test
    void steamRefusingTheSignatureIsRefusedHere() {
        steam.answer = false;
        assertNull(verify(assertion()));
    }

    // ---- the takeover ----------------------------------------------------

    @Test
    void assertionIssuedToAnotherSiteIsRefused() {
        // Exactly the attack: a real, Steam-signed, never-used assertion that
        // was produced by someone else's "Sign in through Steam" button.
        Map<String, String[]> foreign = assertion();
        foreign.put("openid.return_to",
                new String[]{"https://evil.example.com/steam/callback?o=https%3A%2F%2Fevil.example.com"});

        assertNull(verify(foreign));
        assertEquals(0, steam.asked.get(), "must be refused without asking Steam");
    }

    @Test
    void assertionForOurHostButADifferentPathIsRefused() {
        // A near-miss: same origin, wrong callback. Prefix matching would pass
        // this; equality is what we want.
        Map<String, String[]> p = assertion();
        p.put("openid.return_to", new String[]{ORIGIN + "/api/auth/steam/callback/../../elsewhere"});
        assertNull(verify(p));
    }

    @Test
    void missingReturnToIsRefused() {
        Map<String, String[]> p = assertion();
        p.remove("openid.return_to");
        assertNull(verify(p));
        assertEquals(0, steam.asked.get());
    }

    // ---- the other three bindings ----------------------------------------

    @Test
    void assertionFromAnotherOpenIdProviderIsRefused() {
        Map<String, String[]> p = assertion();
        p.put("openid.op_endpoint", new String[]{"https://openid.example.net/login"});
        assertNull(verify(p));
        assertEquals(0, steam.asked.get());
    }

    @Test
    void identityDisagreeingWithClaimedIdIsRefused() {
        Map<String, String[]> p = assertion();
        p.put("openid.identity",
                new String[]{"https://steamcommunity.com/openid/id/76561198000000999"});
        assertNull(verify(p));
    }

    @Test
    void nonSteamClaimedIdIsRefused() {
        Map<String, String[]> p = assertion();
        p.put("openid.claimed_id", new String[]{"https://evil.example.com/openid/id/76561198000000001"});
        assertNull(verify(p));
        assertEquals(0, steam.asked.get());
    }

    // ---- replay ----------------------------------------------------------

    @Test
    void theSameAssertionCannotBeUsedTwice() {
        Map<String, String[]> p = assertion();
        assertEquals(STEAM_ID, verify(p));
        assertNull(verify(p), "second use of one nonce is a replay");
        assertEquals(1, steam.asked.get(), "the replay must not reach Steam");
    }

    @Test
    void anAssertionRecoveredFromLogsIsTooOldToUse() {
        // The callback's openid parameters ride the query string, so nginx
        // records them and the admin console renders them. Past the TTL the
        // recorded copy is worthless even to a fresh process.
        Map<String, String[]> p = assertion();
        p.put("openid.response_nonce",
                new String[]{nonceAt(Instant.now().minusMillis(SteamAuthService.NONCE_TTL_MS + 60_000))});
        assertNull(verify(p));
        assertEquals(0, steam.asked.get());
    }

    @Test
    void aNonceFromTheFutureIsRefusedBeyondClockSkew() {
        Map<String, String[]> p = assertion();
        p.put("openid.response_nonce",
                new String[]{nonceAt(Instant.now().plusMillis(SteamAuthService.NONCE_FUTURE_SKEW_MS + 60_000))});
        assertNull(verify(p));
    }

    @Test
    void mildClockSkewStillLogsIn() {
        Map<String, String[]> p = assertion();
        p.put("openid.response_nonce", new String[]{nonceAt(Instant.now().plusSeconds(30))});
        assertEquals(STEAM_ID, verify(p));
    }

    @Test
    void malformedOrMissingNonceIsRefused() {
        Map<String, String[]> garbage = assertion();
        garbage.put("openid.response_nonce", new String[]{"not-a-timestamp-at-all"});
        assertNull(verify(garbage));

        Map<String, String[]> absent = assertion();
        absent.remove("openid.response_nonce");
        assertNull(verify(absent));
    }

    // ---- origin policy ---------------------------------------------------

    @Test
    void publicAddressesAreNoLongerAcceptableOrigins() {
        // The old default matched any IPv4, so a link that genuinely pointed at
        // our domain could name an attacker's box as the origin to return to.
        assertFalse(steam.isAllowedOrigin("http://203.0.113.5"));
        assertFalse(steam.isAllowedOrigin("https://8.8.8.8:5173"));
        assertFalse(steam.isAllowedOrigin("https://evil.example.com"));
        assertFalse(steam.isAllowedOrigin(null));
    }

    @Test
    void theWaysPeopleActuallyReachTheDashboardStillWork() {
        assertTrue(steam.isAllowedOrigin("https://rustbot.ccdray.com"));
        assertTrue(steam.isAllowedOrigin("http://home.example.net:5173"));
        assertTrue(steam.isAllowedOrigin("http://localhost:5173"));
        assertTrue(steam.isAllowedOrigin("http://127.0.0.1:5174"));
        assertTrue(steam.isAllowedOrigin("http://192.168.1.40:5173"));
        assertTrue(steam.isAllowedOrigin("http://10.0.0.7:5173"));
        assertTrue(steam.isAllowedOrigin("http://172.16.4.2:5173"));
        assertTrue(steam.isAllowedOrigin("http://rustbot:5173"));
    }

    @Test
    void theRegisteredReturnToAndTheCheckedOneAreTheSameString() {
        // If these ever drift, every login breaks (or, worse, stops being bound
        // to us at all) — so the login URL is asserted to contain the exact
        // value the callback will demand.
        String returnTo = steam.returnToFor(ORIGIN);
        assertTrue(steam.buildLoginUrl(ORIGIN)
                .contains(java.net.URLEncoder.encode(returnTo, java.nio.charset.StandardCharsets.UTF_8)));
    }
}
