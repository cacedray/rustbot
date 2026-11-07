package nrck.rustplusBackend.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.TextNode;

/**
 * node-bot answers read as text, then parsed. Asking RestTemplate for a
 * {@code JsonNode} directly makes the content type part of the contract: an
 * answer node-bot sends as {@code res.send("ok")} (text/plain) fails the
 * conversion and reads as a failed CALL, although the action happened. For a
 * re-arm that would be "502, the gate may still be closed" about a gate that
 * just opened.
 */
final class NodeJson {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private NodeJson() {
    }

    /** null for no body; the parsed JSON; else the raw text as a JSON string. */
    static JsonNode parse(String raw) {
        if (raw == null || raw.isBlank()) return null;
        try {
            return MAPPER.readTree(raw);
        } catch (java.io.IOException e) {
            return TextNode.valueOf(raw);
        }
    }
}
