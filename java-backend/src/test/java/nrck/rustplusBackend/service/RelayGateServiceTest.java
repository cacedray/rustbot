package nrck.rustplusBackend.service;

import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.alert.Alert;
import nrck.rustplusBackend.alert.AlertRouter;
import nrck.rustplusBackend.model.RelayGateState;
import org.bson.Document;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;
import org.springframework.http.HttpStatus;
import org.springframework.web.client.ResourceAccessException;
import org.springframework.web.client.RestTemplate;

import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/** The relay gate's record and alert (docs/rustplus-relay.md section 4). */
class RelayGateServiceTest {

    private MongoTemplate mongoTemplate;
    private AlertRouter alerts;
    private RestTemplate restTemplate;
    private RelayGateService gate;

    @BeforeEach
    void setUp() {
        mongoTemplate = mock(MongoTemplate.class);
        alerts = spy(new AlertRouter(List.of()));
        restTemplate = mock(RestTemplate.class);
        gate = new RelayGateService(mongoTemplate, alerts, restTemplate,
                new BackendConfig.BotConfig("http://node", "ws://node/ws", "key")) {
            @Override long now() { return 1_789_000_000_000L; }
        };
    }

    @Test
    void noRecordIsAnOpenGate() {
        Map<String, Object> state = gate.state();
        assertEquals(false, state.get("tripped"));
        assertNull(state.get("since"));
        assertEquals(List.of(), state.get("events"));
    }

    @Test
    void aStoredTripReadsBack() {
        RelayGateState doc = new RelayGateState();
        doc.setId(RelayGateState.ID);
        doc.setTripped(true);
        doc.setReason("429 from 2 bots");
        doc.setSince(5L);
        when(mongoTemplate.findById(RelayGateState.ID, RelayGateState.class)).thenReturn(doc);

        assertEquals(Map.of("tripped", true, "reason", "429 from 2 bots", "since", 5L, "events", List.of()),
                gate.state());
    }

    /** A trip is an event with a cause: CRITICAL at once (which pings), no grace. */
    @Test
    void aTripReportIsPersistedAndRaisesCriticalAtOnce() {
        gate.recordTrip("403 from 3 bots across 2 accounts", List.of(Map.of("botId", "b1", "status", 403)));

        ArgumentCaptor<Update> update = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate).upsert(any(Query.class), update.capture(), eq(RelayGateState.class));
        Document u = update.getValue().getUpdateObject();
        assertEquals(true, ((Document) u.get("$set")).get("tripped"));
        assertEquals("403 from 3 bots across 2 accounts", ((Document) u.get("$set")).get("reason"));
        assertEquals(1_789_000_000_000L, ((Document) u.get("$setOnInsert")).get("since"),
                "since is set on the first trip only");
        verify(alerts).raise(eq(RelayGateService.ALERT_KEY), eq(Alert.Severity.CRITICAL), anyString(),
                contains("403 from 3 bots"));
    }

    @Test
    void reArmClearsTheRecordThenNodeThenTheAlert() {
        gate.recordTrip("x", null);
        assertTrue(alerts.isActive(RelayGateService.ALERT_KEY));

        var res = gate.rearm("Nils");

        assertEquals(HttpStatus.OK, res.getStatusCode());
        var order = inOrder(mongoTemplate, restTemplate);
        order.verify(mongoTemplate).remove(any(Query.class), eq(RelayGateState.class));
        order.verify(restTemplate).postForObject(eq("http://node/relay/rearm"), any(), eq(String.class));
        assertFalse(alerts.isActive(RelayGateService.ALERT_KEY));
    }

    /** The content type of node's answer is not part of the contract; the status is. */
    @Test
    void aPlainTextAnswerFromNodeIsStillASuccess() {
        gate.recordTrip("x", null);
        when(restTemplate.postForObject(eq("http://node/relay/rearm"), any(), eq(String.class))).thenReturn("ok");

        var res = gate.rearm("Nils");

        assertEquals(HttpStatus.OK, res.getStatusCode());
        assertEquals("ok", ((com.fasterxml.jackson.databind.JsonNode) res.getBody().get("node")).asText());
        assertFalse(alerts.isActive(RelayGateService.ALERT_KEY));
    }

    /** node still closed: say so, and keep the alert up until a re-arm lands there too. */
    @Test
    void aReArmNodeDidNotTakeIsA502AndKeepsTheAlert() {
        gate.recordTrip("x", null);
        when(restTemplate.postForObject(eq("http://node/relay/rearm"), any(), eq(String.class)))
                .thenThrow(new ResourceAccessException("refused"));

        var res = gate.rearm("Nils");

        assertEquals(HttpStatus.BAD_GATEWAY, res.getStatusCode());
        assertTrue(alerts.isActive(RelayGateService.ALERT_KEY));
    }

    // ---- recovering a trip from node-bot's /stats --------------------------------

    private void nodeGate(String json) {
        when(restTemplate.getForObject(eq("http://node/relay/gate"), eq(String.class))).thenReturn(json);
    }

    private void lastRearm(Long at) {
        when(mongoTemplate.findById(eq(RelayGateService.REARM_ID), eq(Document.class), eq("system_state")))
                .thenReturn(at == null ? null : new Document("_id", RelayGateService.REARM_ID).append("at", at));
    }

    @Test
    void aReArmIsRememberedInMongo() {
        gate.rearm("Nils");

        ArgumentCaptor<Update> update = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate).upsert(any(Query.class), update.capture(), eq("system_state"));
        assertEquals(1_789_000_000_000L, ((Document) update.getValue().getUpdateObject().get("$set")).get("at"));
        assertEquals(1_789_000_000_000L, gate.lastRearmAt());
    }

    @Test
    void aTripNewerThanTheLastReArmIsRecorded() {
        lastRearm(1_788_000_000_000L);
        nodeGate("{\"tripped\":true,\"reason\":\"429 from 2 bots\",\"since\":1788500000000}");

        assertEquals(RelayGateService.Recovery.RECORDED, gate.recoverTrip("stats reason", List.of()));

        ArgumentCaptor<Update> update = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate).upsert(any(Query.class), update.capture(), eq(RelayGateState.class));
        assertEquals("recovered from node stats: 429 from 2 bots",
                ((Document) update.getValue().getUpdateObject().get("$set")).get("reason"));
        assertTrue(alerts.isActive(RelayGateService.ALERT_KEY));
    }

    /** Never re-armed: any trip node-bot still holds is real. */
    @Test
    void withoutAnyReArmAStillTrippedNodeIsRecorded() {
        lastRearm(null);
        nodeGate("{\"tripped\":true}");

        assertEquals(RelayGateService.Recovery.RECORDED, gate.recoverTrip("from stats", null));
        verify(mongoTemplate).upsert(any(Query.class), any(Update.class), eq(RelayGateState.class));
    }

    /** The /stats snapshot predates a re-arm node-bot has since applied: writing it would undo the re-arm. */
    @Test
    void aNodeThatSaysOpenNowIsNotRecorded() {
        nodeGate("{\"tripped\":false}");

        assertEquals(RelayGateService.Recovery.OPEN, gate.recoverTrip("r", null));
        verify(mongoTemplate, never()).upsert(any(Query.class), any(Update.class), eq(RelayGateState.class));
    }

    @Test
    void aTripFromBeforeTheLastReArmIsNotRecorded() {
        lastRearm(1_789_000_000_000L);
        nodeGate("{\"tripped\":true,\"since\":1788999999999}");
        assertEquals(RelayGateService.Recovery.STILL_TRIPPED, gate.recoverTrip("r", null));

        nodeGate("{\"tripped\":true}");       // no since: cannot prove it is newer
        assertEquals(RelayGateService.Recovery.STILL_TRIPPED, gate.recoverTrip("r", null));

        verify(mongoTemplate, never()).upsert(any(Query.class), any(Update.class), eq(RelayGateState.class));
    }

    @Test
    void anUnreadableNodeGateRecordsNothing() {
        when(restTemplate.getForObject(eq("http://node/relay/gate"), eq(String.class)))
                .thenThrow(new ResourceAccessException("refused"));

        assertEquals(RelayGateService.Recovery.UNKNOWN, gate.recoverTrip("r", null));
        verify(mongoTemplate, never()).upsert(any(Query.class), any(Update.class), eq(RelayGateState.class));
    }

    @Test
    void aManualTripGoesThroughNodeAndIsRecordedInsertOnly() {
        var res = gate.adminTrip("testing", "Nils");

        assertEquals(HttpStatus.OK, res.getStatusCode());
        verify(restTemplate).postForObject(eq("http://node/relay/trip"),
                eq(Map.of("reason", "manual trip by Nils: testing")), eq(String.class));
        ArgumentCaptor<Update> update = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate).upsert(any(Query.class), update.capture(), eq(RelayGateState.class));
        assertNull(update.getValue().getUpdateObject().get("$set"),
                "node's own report carries the evidence; this must not overwrite it");
        assertTrue(alerts.isActive(RelayGateService.ALERT_KEY));
    }

    @Test
    void aManualTripNodeDidNotTakeRecordsNothing() {
        when(restTemplate.postForObject(eq("http://node/relay/trip"), any(), eq(String.class)))
                .thenThrow(new ResourceAccessException("refused"));

        var res = gate.adminTrip(null, "Nils");

        assertEquals(HttpStatus.BAD_GATEWAY, res.getStatusCode());
        verify(mongoTemplate, never()).upsert(any(Query.class), any(Update.class), eq(RelayGateState.class));
        assertFalse(alerts.isActive(RelayGateService.ALERT_KEY));
    }
}
