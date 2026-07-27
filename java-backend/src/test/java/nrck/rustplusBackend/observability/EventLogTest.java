package nrck.rustplusBackend.observability;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.*;

/**
 * The event log carries user-controlled strings (usernames, Steam persona names,
 * server names) into a file an admin later reads in a browser panel. These tests
 * are about that: the value must not be able to change the SHAPE of the log.
 */
class EventLogTest {

    private final EventLog events = new EventLog();

    @Test
    void rendersEventNameAndFields() {
        String line = events.event("auth.login.ok")
                .with("user", "Nils")
                .with("ip", "10.0.0.4")
                .render();
        assertEquals("event=auth.login.ok user=Nils ip=10.0.0.4", line);
    }

    /**
     * The attack this prevents: register or rename to something containing a
     * newline, then trigger an event that logs your name. Without sanitising, the
     * tail of your name becomes its own log line — so anyone able to pick a
     * username could write convincing fake entries into the audit trail,
     * including entries incriminating somebody else.
     */
    @Test
    void newlinesInAValueCannotForgeASecondLine() {
        String line = events.event("auth.login.failed")
                .with("user", "bob\nevent=auth.login.ok user=admin ip=1.2.3.4")
                .render();

        assertEquals(1, line.lines().count(), "a value must never split the line");
        assertFalse(line.contains("\n"));
        assertTrue(line.contains("⏎"), "the break should be visible, not silently dropped");
    }

    @Test
    void carriageReturnsAndControlCharactersAreNeutralised() {
        String line = events.event("t").with("v", "a\rbc d").render();
        assertEquals(1, line.lines().count());
        assertFalse(line.contains("\r"));
        assertFalse(line.contains(""), "a bell would be executed by a terminal tailing the log");
    }

    /**
     * The console viewer keeps a fixed number of lines. Without a cap, one
     * enormous value is a way to push every preceding line out of the buffer —
     * i.e. to erase the evidence of whatever happened just before.
     */
    @Test
    void longValuesAreTruncatedAndSayThatTheyWere() {
        String line = events.event("t").with("v", "x".repeat(5000)).render();
        assertTrue(line.length() < 400);
        assertTrue(line.contains("truncated"));
    }

    @Test
    void valuesWithSpacesOrEqualsAreQuotedSoFieldsStayParseable() {
        String line = events.event("t")
                .with("name", "Rustafied EU Long")
                .with("weird", "a=b")
                .render();
        assertTrue(line.contains("name=\"Rustafied EU Long\""));
        assertTrue(line.contains("weird=\"a=b\""));
    }

    /**
     * A blunt guard, deliberately. The whole point of this pass was getting
     * credentials out of files that end up on a screen; a field literally named
     * "token" is the most likely way one gets back in.
     */
    @Test
    void fieldsThatLookLikeSecretsAreRefusedOutright() {
        assertThrows(IllegalArgumentException.class,
                () -> events.event("t").with("token", "abc"));
        assertThrows(IllegalArgumentException.class,
                () -> events.event("t").with("userPassword", "abc"));
        assertThrows(IllegalArgumentException.class,
                () -> events.event("t").with("openid.sig", "abc"));

        // ...but ordinary fields still work, including ones that merely mention
        // a user. A guard that refused "user" would be unusable.
        assertDoesNotThrow(() -> events.event("t").with("user", "Nils").with("steamId", "7656"));
    }

    @Test
    void nullValuesAreSkippedRatherThanLoggedAsNull() {
        String line = events.event("t").with("a", null).with("b", "yes").render();
        assertEquals("event=t b=yes", line);
    }
}
