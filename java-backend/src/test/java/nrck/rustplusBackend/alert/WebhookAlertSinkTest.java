package nrck.rustplusBackend.alert;

import org.junit.jupiter.api.Test;

import java.time.Instant;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;

class WebhookAlertSinkTest {

    private static final List<String> ME = List.of("123456789012345678");
    private static final Instant AT = Instant.parse("2026-08-15T17:00:00Z");

    private static Alert alert(String key, Alert.Severity severity, boolean resolved) {
        return new Alert(key, severity, "title", "detail", AT, resolved);
    }

    @Test
    void parseUserIdsAcceptsCommaOrWhitespaceAndDropsJunk() {
        assertEquals(List.of(), WebhookAlertSink.parseUserIds(""));
        assertEquals(List.of(), WebhookAlertSink.parseUserIds(null));
        assertEquals(ME, WebhookAlertSink.parseUserIds("123456789012345678"));
        assertEquals(
                List.of("1", "2"),
                WebhookAlertSink.parseUserIds("1, 2\nnot-an-id,3x"));
    }

    @Test
    void criticalRaisesPingAndBmGatewayWarningsDoToo() {
        assertTrue(WebhookAlertSink.shouldPing(
                alert("mongo.unreachable", Alert.Severity.CRITICAL, false), ME));
        assertTrue(WebhookAlertSink.shouldPing(
                alert("bm-gateway.unreachable", Alert.Severity.WARNING, false), ME));
        assertTrue(WebhookAlertSink.shouldPing(
                alert("bm-gateway.breaker-open", Alert.Severity.WARNING, false), ME));
        assertTrue(WebhookAlertSink.shouldPing(
                alert("bm-gateway.breaker-open", Alert.Severity.CRITICAL, false), ME));
    }

    @Test
    void routineWarningsAndResolvesDoNotPing() {
        assertFalse(WebhookAlertSink.shouldPing(
                alert("bots.down", Alert.Severity.WARNING, false), ME));
        assertFalse(WebhookAlertSink.shouldPing(
                alert("discord.down", Alert.Severity.WARNING, false), ME));
        assertFalse(WebhookAlertSink.shouldPing(
                alert("mongo.unreachable", Alert.Severity.CRITICAL, true), ME));
        assertFalse(WebhookAlertSink.shouldPing(
                alert("bm-gateway.unreachable", Alert.Severity.WARNING, true), ME));
        assertFalse(WebhookAlertSink.shouldPing(
                alert("mongo.unreachable", Alert.Severity.CRITICAL, false), List.of()));
    }

    @Test
    void jsonMentionsOnlyOnImpactfulRaises() {
        String pinged = WebhookAlertSink.json(
                alert("bm-gateway.unreachable", Alert.Severity.WARNING, false), ME);
        assertTrue(pinged.contains("<@123456789012345678>"));
        assertTrue(pinged.contains("\"allowed_mentions\":{\"users\":[\"123456789012345678\"]}"));

        String quiet = WebhookAlertSink.json(
                alert("bots.down", Alert.Severity.WARNING, false), ME);
        assertFalse(quiet.contains("<@"));
        assertFalse(quiet.contains("allowed_mentions"));

        String recovered = WebhookAlertSink.json(
                alert("mongo.unreachable", Alert.Severity.CRITICAL, true), ME);
        assertFalse(recovered.contains("<@"));
        assertTrue(recovered.contains("\"severity\":\"RESOLVED\""));
    }
}
