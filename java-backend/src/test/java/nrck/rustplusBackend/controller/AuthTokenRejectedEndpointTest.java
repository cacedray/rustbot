package nrck.rustplusBackend.controller;

import nrck.rustplusBackend.RustPlusAppWebsocketConnector;
import nrck.rustplusBackend.alert.AlertRouter;
import nrck.rustplusBackend.alert.HealthMonitor;
import nrck.rustplusBackend.service.RelayGateService;
import nrck.rustplusBackend.service.RustPlusTokens;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/**
 * {@code POST /system/authTokenRejected {steamId, iss, status}}: node-bot's report
 * that the relay answered 403 for a token it believed valid. A malformed body is
 * a 400 and marks nothing; the service-authority gate is pinned in
 * ErrorDispatchSecurityTest, where the real security chain runs.
 */
class AuthTokenRejectedEndpointTest {

    private RustPlusTokens tokens;
    private SystemController controller;

    @BeforeEach
    void setUp() {
        tokens = mock(RustPlusTokens.class);
        controller = new SystemController(mock(RustPlusAppWebsocketConnector.class), mock(AlertRouter.class),
                mock(HealthMonitor.class), mock(RelayGateService.class), tokens);
    }

    private static Map<String, Object> body(Object steamId, Object iss, Object status) {
        Map<String, Object> body = new HashMap<>();
        body.put("steamId", steamId);
        body.put("iss", iss);
        body.put("status", status);
        return body;
    }

    @Test
    void aWellFormedReportMarksAndCounts() {
        when(tokens.markRejected("76561198000000001", 1_789_000_000L, 403)).thenReturn(2);

        var res = controller.authTokenRejected(body("76561198000000001", 1_789_000_000L, 403));

        assertEquals(200, res.getStatusCode().value());
        assertEquals(Map.of("marked", 2), res.getBody());
    }

    /** Jackson reads a JSON integer that fits as Integer; a seconds value from JS may be either. */
    @Test
    void issMayArriveAsIntegerOrWholeDouble() {
        controller.authTokenRejected(body("76561198000000001", 1_789_000_000, 403));
        controller.authTokenRejected(body("76561198000000001", 1.789E9, 403.0));

        verify(tokens, times(2)).markRejected("76561198000000001", 1_789_000_000L, 403);
    }

    /**
     * A token without an iss claim cannot match any stored token. 200 with
     * nothing marked, not 400, so node-bot does not retry it forever.
     */
    @Test
    void aMissingOrNullIssIsA200ThatMarksNothing() {
        var nullIss = controller.authTokenRejected(body("76561198000000001", null, 403));
        Map<String, Object> noIss = new HashMap<>();
        noIss.put("steamId", "76561198000000001");
        noIss.put("status", 403);
        var missingIss = controller.authTokenRejected(noIss);

        assertEquals(200, nullIss.getStatusCode().value());
        assertEquals(Map.of("marked", 0), nullIss.getBody());
        assertEquals(200, missingIss.getStatusCode().value());
        assertEquals(Map.of("marked", 0), missingIss.getBody());
        verify(tokens, never()).markRejected(anyString(), anyLong(), anyInt());
    }

    @Test
    void aMalformedBodyIsA400AndMarksNothing() {
        List<Map<String, Object>> bad = List.of(
                body(null, 1_789_000_000L, 403),
                body(" ", 1_789_000_000L, 403),
                body(76561198000000001L, 1_789_000_000L, 403),        // steamId must be a string
                body("76561198000000001", "1789000000", 403),         // iss must be a number
                body("76561198000000001", 1.5, 403),                  // ...a whole one
                body("76561198000000001", 0, 403),
                body("76561198000000001", 1_789_000_000L, null),
                body("76561198000000001", 1_789_000_000L, "403"));
        for (Map<String, Object> b : bad) {
            assertEquals(400, controller.authTokenRejected(b).getStatusCode().value(), b.toString());
        }
        assertEquals(400, controller.authTokenRejected(null).getStatusCode().value());
        verify(tokens, never()).markRejected(anyString(), anyLong(), anyInt());
    }
}
