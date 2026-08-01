package nrck.rustplusBackend;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.*;

/**
 * A JWT subject is a steamId for Steam accounts and a username for everyone
 * else, and the principal is resolved by SHAPE: seventeen digits is looked up as
 * a steamId first. So an account with no steamId and a seventeen-digit username
 * would authenticate as whichever Steam user owns that SteamID64 — same subject,
 * same tv claim, since both default to 0.
 *
 * <p>Not reachable while registration is Steam-only. It becomes reachable the
 * moment any account exists without a steamId, which is one line of code away.
 */
class ReservedUsernamesTest {

    @Test
    void aSteamIdShapedUsernameIsRefused() {
        assertTrue(ReservedUsernames.isReserved("76561198000000000"));
        assertTrue(ReservedUsernames.isReserved("  76561198000000000  "), "trimmed before the shape test");
        assertTrue(ReservedUsernames.isReserved("00000000000000000"));
    }

    @Test
    void ordinaryDigitsAreStillAllowed() {
        assertFalse(ReservedUsernames.isReserved("1234567890123456"), "16 digits");
        assertFalse(ReservedUsernames.isReserved("123456789012345678"), "18 digits");
        assertFalse(ReservedUsernames.isReserved("7656119800000000a"), "not all digits");
        assertFalse(ReservedUsernames.isReserved("42"));
    }

    @Test
    void theOriginalReservedNamesStillHold() {
        assertTrue(ReservedUsernames.isReserved("server"));
        assertTrue(ReservedUsernames.isReserved("ADMIN"));
        assertTrue(ReservedUsernames.isReserved(" root "));
        assertFalse(ReservedUsernames.isReserved("nils"));
        assertFalse(ReservedUsernames.isReserved(null));
    }
}
