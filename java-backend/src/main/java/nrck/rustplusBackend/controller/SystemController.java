package nrck.rustplusBackend.controller;

import nrck.rustplusBackend.RustPlusAppWebsocketConnector;
import nrck.rustplusBackend.alert.Alert;
import nrck.rustplusBackend.alert.AlertRouter;
import nrck.rustplusBackend.alert.HealthMonitor;
import nrck.rustplusBackend.service.RelayGateService;
import nrck.rustplusBackend.service.RustPlusTokens;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

@RestController
@RequestMapping("/system")
public class SystemController {

    private final RustPlusAppWebsocketConnector connector;
    private final AlertRouter alerts;
    private final HealthMonitor monitor;
    private final RelayGateService relayGate;
    private final RustPlusTokens rustPlusTokens;

    public SystemController(RustPlusAppWebsocketConnector connector, AlertRouter alerts,
                            HealthMonitor monitor, RelayGateService relayGate, RustPlusTokens rustPlusTokens) {
        this.connector = connector;
        this.alerts = alerts;
        this.monitor = monitor;
        this.relayGate = relayGate;
        this.rustPlusTokens = rustPlusTokens;
    }

    /**
     * node-bot reports, once per token, that Facepunch's relay answered 403 for an
     * account token it believed valid: {@code {steamId, iss, status}}, iss in epoch
     * SECONDS (the token's own claim). The matching credentials are marked
     * {@code authTokenRejectedAt}, so /bots/start stops handing that token out and
     * the dashboard says "link Rust+ again". Service account only (SecurityConfig).
     *
     * @return 200 {@code {marked: n}} (n = 0 when iss is missing or null), or 400
     *         for an otherwise malformed body
     */
    @PostMapping("/authTokenRejected")
    public ResponseEntity<?> authTokenRejected(@RequestBody(required = false) Map<String, Object> body) {
        Object steamId = body == null ? null : body.get("steamId");
        Object iss = body == null ? null : body.get("iss");
        Object status = body == null ? null : body.get("status");
        if (body != null && iss == null) {
            // A token without an iss claim matches no stored token by
            // construction. Answered 200, not 400, so node-bot does not retry a
            // report that can never mark anything.
            return ResponseEntity.ok(Map.of("marked", 0));
        }
        if (!(steamId instanceof String sid) || sid.isBlank()
                || !isWholeNumber(iss) || ((Number) iss).longValue() <= 0
                || !isWholeNumber(status)) {
            return ResponseEntity.badRequest()
                    .body(Map.of("error", "body must be {steamId: string, iss: epoch seconds, status: number}"));
        }
        int marked = rustPlusTokens.markRejected(sid.trim(), ((Number) iss).longValue(), ((Number) status).intValue());
        return ResponseEntity.ok(Map.of("marked", marked));
    }

    private static boolean isWholeNumber(Object value) {
        if (value instanceof Integer || value instanceof Long || value instanceof java.math.BigInteger) return true;
        return value instanceof Number n && Double.isFinite(n.doubleValue()) && n.doubleValue() == Math.rint(n.doubleValue());
    }

    /**
     * node-bot reads the relay gate here first thing on boot
     * ({@code {tripped, reason, since, events}}), so a trip survives its restart.
     * Service account only (SecurityConfig). A 5xx here (Mongo down) is a real
     * answer: node-bot then starts the gate CLOSED and retries every 30s.
     */
    @GetMapping("/relayGate")
    public ResponseEntity<Map<String, Object>> relayGate() {
        return ResponseEntity.ok(relayGate.state());
    }

    /**
     * node-bot reports that its relay gate tripped ({@code {reason, events}}).
     * Persisted, and raises the CRITICAL {@code relay.gate-tripped} at once.
     */
    @PostMapping("/relayGate/trip")
    public ResponseEntity<Map<String, Object>> relayGateTrip(@RequestBody(required = false) Map<String, Object> body) {
        Object reason = body == null ? null : body.get("reason");
        Object events = body == null ? null : body.get("events");
        return ResponseEntity.ok(relayGate.recordTrip(reason == null ? null : String.valueOf(reason), events));
    }

    /** Whether the node-bot runtime is currently connected to the backend. */
    @GetMapping("/status")
    public ResponseEntity<Map<String, Boolean>> status() {
        return ResponseEntity.ok(Map.of("botAppRunning", connector.isConnected()));
    }

    /**
     * The whole health picture in one call, for something that has to render it
     * somewhere other than the admin panel — currently the community Discord bot's
     * status presence.
     *
     * <p>The verdict comes from the <b>alert table</b>, not from the raw numbers.
     * That distinction is the entire design: every condition in
     * {@link HealthMonitor} carries a grace period sized for normal events (the
     * game servers reboot daily and drop every bot with them), so a light driven
     * by the numbers would go red every single day for something nobody needs to
     * look at. An active alert has already outlived its grace.
     *
     * <p>{@code unknown} is a real answer and not a failure: the monitor's first
     * pass is a full interval after boot, and reporting {@code ok} in that window
     * would be a guess dressed up as a measurement.
     *
     * <p>Gated to admin and the service account in {@code SecurityConfig} — it
     * names internal conditions, so it is not the public liveness probe.
     * {@code /actuator/health} is still that.
     */
    @GetMapping("/health")
    public ResponseEntity<Map<String, Object>> health() {
        List<Alert> active = alerts.active();
        // Read the snapshot ONCE. It is replaced wholesale by the monitor thread,
        // so two reads can straddle a pass and report a verdict that disagrees with
        // the numbers printed beside it.
        HealthMonitor.Snapshot snap = monitor.snapshot();

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("status", verdict(active, snap));
        out.put("botAppRunning", connector.isConnected());
        out.put("monitored", snap != null);
        if (snap != null) {
            out.put("checkedAt", snap.at().toString());
            out.put("bots", Map.of("total", snap.botsTotal(), "connected", snap.botsConnected()));
            Map<String, Object> fcm = new LinkedHashMap<>();
            fcm.put("live", snap.fcmLive());
            // -1 means Mongo could not be counted. Omitted rather than passed on,
            // so nothing downstream has to know the sentinel to avoid printing it.
            if (snap.fcmExpected() >= 0) fcm.put("expected", snap.fcmExpected());
            out.put("fcm", fcm);
            out.put("gatewayOk", snap.gatewayOk());
        }

        List<Map<String, Object>> alertList = new ArrayList<>();
        for (Alert a : active) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("key", a.key());
            m.put("severity", a.severity().name());
            m.put("title", a.title());
            m.put("detail", a.detail());
            m.put("since", a.at().toString());
            alertList.add(m);
        }
        out.put("alerts", alertList);

        return ResponseEntity.ok(out);
    }

    /**
     * Worst active severity, as one word. INFO deliberately does not move the
     * light: it exists for things worth a record, not things worth a colour.
     */
    private String verdict(List<Alert> active, HealthMonitor.Snapshot snap) {
        if (snap == null) return "unknown";
        boolean degraded = false;
        for (Alert a : active) {
            if (a.severity() == Alert.Severity.CRITICAL) return "outage";
            if (a.severity() == Alert.Severity.WARNING) degraded = true;
        }
        return degraded ? "degraded" : "ok";
    }
}
