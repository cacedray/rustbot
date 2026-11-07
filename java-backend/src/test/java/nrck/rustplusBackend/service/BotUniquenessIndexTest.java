package nrck.rustplusBackend.service;

import nrck.rustplusBackend.model.RustPlusBot;
import org.bson.Document;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.aggregation.Aggregation;
import org.springframework.data.mongodb.core.aggregation.AggregationResults;
import org.springframework.data.mongodb.core.index.IndexDefinition;
import org.springframework.data.mongodb.core.index.IndexInfo;
import org.springframework.data.mongodb.core.index.IndexOperations;

import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/**
 * The per-owner uniqueness indexes have to become PARTIAL for the relay: the
 * old (ownerId, ip, port) index covered every document, Mongo indexes a missing
 * field as null, and so an owner's second relay bot (no ip, no port) collided
 * with the first and that pairing died with a duplicate-key error.
 */
class BotUniquenessIndexTest {

    private MongoTemplate mongoTemplate;
    private IndexOperations ops;
    private BotUniquenessIndex index;
    private final List<IndexInfo> existing = new ArrayList<>();
    private List<Document> duplicates = List.of();

    @BeforeEach
    @SuppressWarnings("unchecked")
    void setUp() {
        mongoTemplate = mock(MongoTemplate.class);
        ops = mock(IndexOperations.class);
        when(mongoTemplate.indexOps(RustPlusBot.class)).thenReturn(ops);
        when(ops.getIndexInfo()).thenAnswer(i -> existing);
        when(mongoTemplate.aggregate(any(Aggregation.class), eq(RustPlusBot.class), eq(Document.class)))
                .thenAnswer(i -> new AggregationResults<>(duplicates, new Document()));
        index = new BotUniquenessIndex(mongoTemplate);
    }

    private static IndexInfo info(String name, boolean unique, String partialFilterJson) {
        Document source = new Document("name", name)
                .append("key", new Document("ownerId", 1).append("ip", 1).append("port", 1))
                .append("unique", unique);
        if (partialFilterJson != null) source.append("partialFilterExpression", Document.parse(partialFilterJson));
        return IndexInfo.indexInfoOf(source);
    }

    private Document createdOptions() {
        ArgumentCaptor<IndexDefinition> def = ArgumentCaptor.forClass(IndexDefinition.class);
        verify(ops, atLeastOnce()).createIndex(def.capture());
        return def.getAllValues().get(0).getIndexOptions();
    }

    @Test
    void aFreshDatabaseGetsBothPartialIndexes() {
        index.ensureIndex();

        ArgumentCaptor<IndexDefinition> def = ArgumentCaptor.forClass(IndexDefinition.class);
        verify(ops, times(2)).createIndex(def.capture());
        Document ipPort = def.getAllValues().get(0).getIndexOptions();
        assertEquals("owner_ip_port_unique", ipPort.get("name"));
        assertEquals(Boolean.TRUE, ipPort.get("unique"));
        assertEquals(BotUniquenessIndex.IP_PORT_FILTER, ipPort.get("partialFilterExpression"));
        assertEquals(new Document("ownerId", 1).append("ip", 1).append("port", 1),
                def.getAllValues().get(0).getIndexKeys());
        Document sid = def.getAllValues().get(1).getIndexOptions();
        assertEquals("owner_serverId_unique", sid.get("name"));
        assertEquals(BotUniquenessIndex.SERVER_ID_FILTER, sid.get("partialFilterExpression"));
        assertEquals(new Document("ownerId", 1).append("serverId", 1), def.getAllValues().get(1).getIndexKeys());
    }

    /** Every stack before 2026-11-07 has the full index under the same name. */
    @Test
    void thePreRelayIndexIsDroppedAndRebuiltPartial() {
        existing.add(info("owner_ip_port_unique", true, null));

        assertEquals("replaced", index.ensure(BotUniquenessIndex.IP_PORT_INDEX, BotUniquenessIndex.IP_PORT_FILTER,
                new String[]{"ownerId", "ip", "port"}));

        var order = inOrder(ops);
        order.verify(ops).dropIndex("owner_ip_port_unique");
        order.verify(ops).createIndex(any(IndexDefinition.class));
        assertEquals(BotUniquenessIndex.IP_PORT_FILTER, createdOptions().get("partialFilterExpression"));
    }

    @Test
    void anIndexAlreadyInTheRightShapeIsLeftAlone() {
        existing.add(info("owner_ip_port_unique", true,
                "{\"ip\": {\"$type\": \"string\"}, \"port\": {\"$type\": \"string\"}}"));

        assertEquals("present", index.ensure(BotUniquenessIndex.IP_PORT_INDEX, BotUniquenessIndex.IP_PORT_FILTER,
                new String[]{"ownerId", "ip", "port"}));

        verify(ops, never()).dropIndex(anyString());
        verify(ops, never()).createIndex(any());
    }

    /** Duplicates are reported, never fatal, and nothing is dropped on their account. */
    @Test
    void duplicatesBlockTheIndexWithoutTouchingTheOldOne() {
        existing.add(info("owner_ip_port_unique", true, null));
        duplicates = List.of(new Document("_id", new Document("ownerId", "o").append("ip", "1.2.3.4")).append("n", 2));

        assertEquals("blocked", index.ensure(BotUniquenessIndex.IP_PORT_INDEX, BotUniquenessIndex.IP_PORT_FILTER,
                new String[]{"ownerId", "ip", "port"}));

        verify(ops, never()).dropIndex(anyString());
        verify(ops, never()).createIndex(any());
    }

    @Test
    void aMongoFailureIsNeverFatal() {
        when(ops.getIndexInfo()).thenThrow(new RuntimeException("not authorized"));

        assertDoesNotThrow(() -> index.ensureIndex());
    }
}
