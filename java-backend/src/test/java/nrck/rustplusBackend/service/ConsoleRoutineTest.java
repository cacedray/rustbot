package nrck.rustplusBackend.service;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.*;

/**
 * The rule that decides what the web console shows by default.
 *
 * <p>Getting this wrong in one direction means the console is unreadable again;
 * getting it wrong in the other means an error is hidden, which is worse. Hence
 * the last case: anything unrecognised is kept.
 */
class ConsoleRoutineTest {

    @Test
    void successfulAssetsAndApiCallsAreRoutine() {
        assertTrue(ConsoleService.isRoutine("GET", "/assets/index-a1b2c3.js", 200));
        assertTrue(ConsoleService.isRoutine("GET", "/assets/main.css", 200));
        assertTrue(ConsoleService.isRoutine("GET", "/favicon.ico", 200));
        assertTrue(ConsoleService.isRoutine("GET", "/logo.svg", 304));
        assertTrue(ConsoleService.isRoutine("GET", "/fonts/inter.woff2", 200));
        // The admin panel polling itself every 10 seconds — the line that
        // prompted all of this.
        assertTrue(ConsoleService.isRoutine("GET", "/api/admin/overview", 200));
        assertTrue(ConsoleService.isRoutine("POST", "/api/auth/login", 200));
    }

    @Test
    void aPersonOpeningThePageIsNotRoutine() {
        assertFalse(ConsoleService.isRoutine("GET", "/", 200));
        assertFalse(ConsoleService.isRoutine("GET", "/login", 200));
        assertFalse(ConsoleService.isRoutine("GET", "/dashboard", 200));
        assertFalse(ConsoleService.isRoutine("GET", "/rust-plus-bot-commands", 200));
    }

    @Test
    void anythingThatFailedIsAlwaysShownWhateverThePath() {
        assertFalse(ConsoleService.isRoutine("GET", "/api/admin/overview", 500));
        assertFalse(ConsoleService.isRoutine("GET", "/assets/index.js", 404));
        assertFalse(ConsoleService.isRoutine("POST", "/api/auth/login", 401));
        assertFalse(ConsoleService.isRoutine("GET", "/", 502));
    }

    @Test
    void probesAndPreflightsAreMachineryNotVisits() {
        assertTrue(ConsoleService.isRoutine("HEAD", "/", 200));
        assertTrue(ConsoleService.isRoutine("OPTIONS", "/api/bots", 204));
    }

    /** An unparseable line must fail towards being SEEN, never towards hidden. */
    @Test
    void anUnknownShapeIsKept() {
        assertFalse(ConsoleService.isRoutine("GET", null, 200));
        assertFalse(ConsoleService.isRoutine(null, "/something-odd", 200));
    }
}
