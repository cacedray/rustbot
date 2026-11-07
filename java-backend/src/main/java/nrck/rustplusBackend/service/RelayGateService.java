package nrck.rustplusBackend.service;

import com.fasterxml.jackson.databind.JsonNode;
import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.alert.Alert;
import nrck.rustplusBackend.alert.AlertRouter;
import nrck.rustplusBackend.model.RelayGateState;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestClientException;
import org.springframework.web.client.RestTemplate;

import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * The backend half of node-bot's relay gate (docs/rustplus-relay.md section 4):
 * the trip's durable record, the CRITICAL alert, and the admin's re-arm.
 *
 * <p>The gate itself lives in node-bot ({@code rustplus/relayGate.js}). When it
 * trips, every relay socket closes and node-bot sends nothing at all to
 * companion-rust.facepunch.com, because the pattern that trips it (429s across
 * bots, or token refusals across accounts) is what being banned from the relay
 * looks like on the way in. Nothing re-arms it on a timer: a human looks first.
 */
@Service
public class RelayGateService {

    private static final Logger log = LoggerFactory.getLogger(RelayGateService.class);

    public static final String ALERT_KEY = "relay.gate-tripped";

    /** The evidence list is node-bot's; this only stops a runaway one growing the document. */
    static final int MAX_EVENTS = 100;

    /** {@code system_state} document holding {@code {at}}: epoch ms of the last admin re-arm. */
    static final String REARM_ID = "relayGateLastRearm";
    static final String COLLECTION = "system_state";
    /** Prefix on a trip written from node-bot's /stats because the record was missing it. */
    public static final String RECOVERED_PREFIX = "recovered from node stats: ";

    /** Cache of the last re-arm time; Mongo is the record, this saves a read per monitor pass. */
    private volatile Long lastRearmAt;

    private final MongoTemplate mongoTemplate;
    private final AlertRouter alerts;
    private final RestTemplate restTemplate;
    private final BackendConfig.BotConfig botConfig;

    public RelayGateService(MongoTemplate mongoTemplate, AlertRouter alerts, RestTemplate restTemplate,
                            BackendConfig.BotConfig botConfig) {
        this.mongoTemplate = mongoTemplate;
        this.alerts = alerts;
        this.restTemplate = restTemplate;
        this.botConfig = botConfig;
    }

    long now() {
        return System.currentTimeMillis();
    }

    private static Query byId() {
        return Query.query(Criteria.where("_id").is(RelayGateState.ID));
    }

    /**
     * {@code {tripped, reason, since, events}}; an absent document is an open gate.
     * Throws when Mongo cannot be read: node-bot must then treat the gate as
     * closed, and an answer of "open" made up here would defeat that.
     */
    public Map<String, Object> state() {
        RelayGateState doc = mongoTemplate.findById(RelayGateState.ID, RelayGateState.class);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("tripped", doc != null && doc.isTripped());
        out.put("reason", doc == null ? null : doc.getReason());
        out.put("since", doc == null ? null : doc.getSince());
        out.put("events", doc == null || doc.getEvents() == null ? List.of() : doc.getEvents());
        return out;
    }

    /**
     * node-bot reports a trip ({@code POST /system/relayGate/trip {reason, events}}).
     * Persist it and raise the alert right away: this is an event with a cause,
     * not a condition that needs a grace period to be believed. Idempotent: a
     * repeated report keeps the original {@code since}.
     */
    public Map<String, Object> recordTrip(String reason, Object events) {
        String why = reason == null || reason.isBlank() ? "no reason given" : reason;
        mongoTemplate.upsert(byId(), new Update()
                        .set("tripped", true)
                        .set("reason", why)
                        .set("events", capped(events))
                        .setOnInsert("since", now()),
                RelayGateState.class);
        log.error("Rust+ relay gate TRIPPED: {}. No request reaches companion-rust.facepunch.com "
                + "until an admin re-arms it.", why);
        raiseAlert(why, null);
        return state();
    }

    /** Raise (idempotently) the CRITICAL alert, which pings ALERT_WEBHOOK_PING_USER_IDS. */
    public void raiseAlert(String reason, Long since) {
        alerts.raise(ALERT_KEY, Alert.Severity.CRITICAL,
                "Rust+ relay gate tripped: all relay bots are paused",
                "reason: " + (reason == null || reason.isBlank() ? "unknown" : reason)
                        + (since == null ? "" : ", since " + Instant.ofEpochMilli(since))
                        + ". node-bot sends nothing to companion-rust.facepunch.com until an admin "
                        + "re-arms it in the admin panel (POST /admin/relayGate/rearm).");
    }

    public void resolveAlert() {
        alerts.clear(ALERT_KEY);
    }

    /**
     * Admin re-arm: clear the record first, then tell node-bot. Order matters: if
     * node restarted in between, it boots against the cleared record and comes up
     * open. If node cannot be reached, the record stays cleared and the alert
     * stays up (the health monitor sees node still tripped), and pressing re-arm
     * again finishes the job.
     */
    public ResponseEntity<Map<String, Object>> rearm(String actor) {
        mongoTemplate.remove(byId(), RelayGateState.class);
        // Remembered so a /stats snapshot taken before node-bot saw this re-arm
        // cannot write the old trip back (see recoverTrip).
        long rearmedAt = now();
        lastRearmAt = rearmedAt;
        try {
            mongoTemplate.upsert(Query.query(Criteria.where("_id").is(REARM_ID)),
                    new Update().set("at", rearmedAt), COLLECTION);
        } catch (RuntimeException e) {
            log.warn("could not persist the relay gate re-arm time: {}", e.getMessage());
        }
        log.warn("Rust+ relay gate re-arm requested by {}: record cleared", actor);
        Map<String, Object> out = new LinkedHashMap<>(state());
        try {
            JsonNode node = NodeJson.parse(restTemplate.postForObject(botConfig.REST_URL() + "/relay/rearm",
                    Map.of("actor", actor == null ? "admin" : actor), String.class));
            out.put("node", node);
        } catch (RestClientException e) {
            log.warn("Rust+ relay gate re-arm: node-bot did not answer ({})", e.getMessage());
            out.put("node", null);
            out.put("error", "node-bot did not accept the re-arm; the gate there may still be closed");
            return ResponseEntity.status(HttpStatus.BAD_GATEWAY).body(out);
        }
        resolveAlert();
        return ResponseEntity.ok(out);
    }

    /**
     * Admin manual trip, for testing the switch: node-bot closes the gate
     * ({@code POST /relay/trip {reason}}) and reports back through
     * {@link #recordTrip}. Recorded here as well, insert-only, so the trip is
     * durable even if that report is lost, without overwriting node's evidence
     * when it did arrive first.
     */
    public ResponseEntity<Map<String, Object>> adminTrip(String reason, String actor) {
        String why = "manual trip by " + (actor == null ? "admin" : actor)
                + (reason == null || reason.isBlank() ? "" : ": " + reason);
        JsonNode node;
        try {
            node = NodeJson.parse(restTemplate.postForObject(botConfig.REST_URL() + "/relay/trip",
                    Map.of("reason", why), String.class));
        } catch (RestClientException e) {
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("error", "node-bot did not accept the trip: " + e.getMessage());
            return ResponseEntity.status(HttpStatus.BAD_GATEWAY).body(out);
        }
        mongoTemplate.upsert(byId(), new Update()
                        .setOnInsert("tripped", true)
                        .setOnInsert("reason", why)
                        .setOnInsert("events", List.of())
                        .setOnInsert("since", now()),
                RelayGateState.class);
        raiseAlert(why, null);
        Map<String, Object> out = new LinkedHashMap<>(state());
        out.put("node", node);
        return ResponseEntity.ok(out);
    }

    /** Epoch ms of the last admin re-arm, or null if there never was one (or it cannot be read). */
    Long lastRearmAt() {
        Long cached = lastRearmAt;
        if (cached != null) return cached;
        org.bson.Document doc = mongoTemplate.findById(REARM_ID, org.bson.Document.class, COLLECTION);
        Object at = doc == null ? null : doc.get("at");
        if (at instanceof Number n) {
            lastRearmAt = n.longValue();
            return lastRearmAt;
        }
        return null;
    }

    /** What {@link #recoverTrip} found. */
    public enum Recovery {
        /** node-bot is still tripped by a trip newer than the last re-arm: recorded (and alerted). */
        RECORDED,
        /** node-bot is still tripped, but by a trip from before the last re-arm: not recorded. */
        STILL_TRIPPED,
        /** node-bot now says open: the /stats snapshot was stale. */
        OPEN,
        /** node-bot's gate (or the re-arm time) could not be read: nothing recorded. */
        UNKNOWN
    }

    /**
     * The health monitor saw {@code relayGate.tripped} in node-bot's /stats while
     * the record says open. Before writing that trip down, look again: re-read
     * node's own {@code GET /relay/gate} and record only when it STILL says
     * tripped and its {@code since} is newer than the last re-arm. Otherwise a
     * /stats snapshot taken a moment before an admin re-armed would write the old
     * trip straight back, and the re-arm would undo itself.
     */
    public Recovery recoverTrip(String statsReason, Object events) {
        JsonNode gate;
        Long rearmed;
        try {
            gate = NodeJson.parse(restTemplate.getForObject(botConfig.REST_URL() + "/relay/gate", String.class));
            rearmed = lastRearmAt();
        } catch (RuntimeException e) {
            log.warn("relay gate recovery: could not re-read node-bot's gate or the re-arm time: {}", e.getMessage());
            return Recovery.UNKNOWN;
        }
        if (gate == null || !gate.isObject()) return Recovery.UNKNOWN;
        if (!gate.path("tripped").asBoolean(false)) return Recovery.OPEN;
        Long since = gate.path("since").isNumber() ? gate.path("since").asLong() : null;
        if (rearmed != null && (since == null || since <= rearmed)) {
            log.warn("relay gate: node-bot is still tripped by a trip from before the last re-arm "
                    + "(since {}, re-armed {}); not recording it. Re-arm again if node-bot missed it.", since, rearmed);
            return Recovery.STILL_TRIPPED;
        }
        String reason = gate.hasNonNull("reason") ? gate.path("reason").asText()
                : statsReason == null || statsReason.isBlank() ? "no reason given" : statsReason;
        recordTrip(RECOVERED_PREFIX + reason, events);
        return Recovery.RECORDED;
    }

    /** Stored state plus node-bot's live snapshot ({@code GET /relay/gate}), for the admin panel. */
    public Map<String, Object> adminView() {
        Map<String, Object> out = new LinkedHashMap<>(state());
        try {
            out.put("node", NodeJson.parse(restTemplate.getForObject(botConfig.REST_URL() + "/relay/gate", String.class)));
        } catch (RestClientException e) {
            out.put("node", null);
        }
        return out;
    }

    private static Object capped(Object events) {
        if (events instanceof List<?> list && list.size() > MAX_EVENTS) {
            return new java.util.ArrayList<>(list.subList(list.size() - MAX_EVENTS, list.size()));
        }
        return events == null ? List.of() : events;
    }
}
