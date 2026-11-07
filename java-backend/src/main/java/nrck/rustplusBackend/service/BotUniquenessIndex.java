package nrck.rustplusBackend.service;

import nrck.rustplusBackend.model.RustPlusBot;
import org.bson.Document;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.data.domain.Sort;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.aggregation.Aggregation;
import org.springframework.data.mongodb.core.index.Index;
import org.springframework.data.mongodb.core.index.IndexInfo;
import org.springframework.data.mongodb.core.index.IndexOperations;
import org.springframework.data.mongodb.core.index.PartialIndexFilter;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.stereotype.Component;

import java.util.List;
import java.util.Optional;

/**
 * One bot document per (owner, game server), enforced by the database.
 *
 * <p>{@link RustPlusService} serialises pairing per owner in this process, which
 * closes the race that creates duplicates. This is the other half: a constraint
 * that does not depend on there being exactly one backend process, and a report
 * when the data cannot carry it yet.
 *
 * <p>Since the relay (docs/rustplus-relay.md) a game server is identified one of
 * two ways, so there are two constraints, each PARTIAL:
 * <ul>
 *   <li>{@value #IP_PORT_INDEX} on (ownerId, ip, port), only where ip and port are
 *       strings. It used to cover every document, and Mongo indexes a missing
 *       field as null, so an owner's SECOND relay bot (ip and port both absent)
 *       collided with the first and the pairing died with a duplicate-key error.</li>
 *   <li>{@value #SERVER_ID_INDEX} on (ownerId, serverId), only where serverId is a
 *       string, so legacy bots without one never collide with each other.</li>
 * </ul>
 *
 * <p>Built HERE rather than by an {@code @Indexed(unique = true)} annotation on
 * purpose. Spring's automatic index creation runs during context refresh and a
 * failure there stops the application from starting, and a unique index CAN fail
 * on live data (it did: duplicate (ownerId, ip, port) groups from the race this
 * closes were in prod's data on 2026-08-01). An index that would take production
 * down rather than report a problem is the wrong trade, so this attempts it after
 * startup, logs precisely which groups are blocking it, and leaves the
 * application running either way. Delete the extra documents and the next
 * restart picks the constraint up.
 *
 * <p>An existing index of the same name WITHOUT the partial filter (every stack
 * before 2026-11-07) is dropped and rebuilt. Safe: the old index covered a
 * superset of the documents, so the partial one cannot fail on duplicates the
 * old one allowed, and the in-process pairing lock covers the moment between.
 */
@Component
public class BotUniquenessIndex {

    private static final Logger log = LoggerFactory.getLogger(BotUniquenessIndex.class);

    static final String IP_PORT_INDEX = "owner_ip_port_unique";
    static final String SERVER_ID_INDEX = "owner_serverId_unique";

    static final Document IP_PORT_FILTER = new Document("ip", new Document("$type", "string"))
            .append("port", new Document("$type", "string"));
    static final Document SERVER_ID_FILTER = new Document("serverId", new Document("$type", "string"));

    private final MongoTemplate mongoTemplate;

    public BotUniquenessIndex(MongoTemplate mongoTemplate) {
        this.mongoTemplate = mongoTemplate;
    }

    @EventListener(ApplicationReadyEvent.class)
    public void ensureIndex() {
        ensure(IP_PORT_INDEX, IP_PORT_FILTER, new String[]{"ownerId", "ip", "port"});
        ensure(SERVER_ID_INDEX, SERVER_ID_FILTER, new String[]{"ownerId", "serverId"});
    }

    /** @return what happened, for the log and for tests. */
    String ensure(String name, Document filter, String[] fields) {
        List<Document> duplicates = duplicateGroups(filter, fields);
        if (!duplicates.isEmpty()) {
            log.warn("{} owner+server group(s) hold more than one bot document, so the {} index "
                            + "cannot be built. Each group is two bots in one team chat, doubling every "
                            + "announcement. Delete the extras and restart to enforce it. Groups: {}",
                    duplicates.size(), name, duplicates);
            return "blocked";
        }
        try {
            IndexOperations ops = mongoTemplate.indexOps(RustPlusBot.class);
            Optional<IndexInfo> existing = ops.getIndexInfo().stream()
                    .filter(info -> name.equals(info.getName()))
                    .findFirst();
            if (existing.isPresent()) {
                if (existing.get().isUnique() && filter.equals(parse(existing.get().getPartialFilterExpression()))) {
                    log.info("bot uniqueness index {} is in place", name);
                    return "present";
                }
                // Same name, wrong shape: creating over it would be refused by
                // Mongo (IndexOptionsConflict), so replace it.
                log.info("bot uniqueness index {} has the pre-relay shape (filter {}); replacing it "
                        + "with the partial one", name, existing.get().getPartialFilterExpression());
                ops.dropIndex(name);
            }
            Index index = new Index().named(name).unique().partial(PartialIndexFilter.of(filter));
            for (String field : fields) index.on(field, Sort.Direction.ASC);
            ops.createIndex(index);
            log.info("bot uniqueness index {} is in place", name);
            return existing.isPresent() ? "replaced" : "created";
        } catch (RuntimeException e) {
            // Never fatal: a missing index costs a constraint, a failed startup
            // costs the service.
            log.warn("could not create the {} index: {}", name, e.getMessage());
            return "failed";
        }
    }

    private static Document parse(String json) {
        if (json == null || json.isBlank()) return null;
        try {
            return Document.parse(json);
        } catch (RuntimeException e) {
            return null;
        }
    }

    /**
     * The groups over {@code fields} holding more than one document, among only
     * the documents the partial index would cover. Without that restriction every
     * owner with two relay bots (ip and port null on both) would read as a
     * duplicate and block the very index that is meant to allow them.
     */
    List<Document> duplicateGroups(Document filter, String[] fields) {
        try {
            Criteria covered = new Criteria().andOperator(filter.keySet().stream()
                    .map(field -> Criteria.where(field).type(2)) // BSON type 2 = string
                    .toArray(Criteria[]::new));
            return mongoTemplate.aggregate(
                    Aggregation.newAggregation(
                            Aggregation.match(covered),
                            Aggregation.group(fields).count().as("n"),
                            Aggregation.match(Criteria.where("n").gt(1))),
                    RustPlusBot.class,
                    Document.class).getMappedResults();
        } catch (RuntimeException e) {
            log.warn("duplicate-bot check failed: {}", e.getMessage());
            return List.of();
        }
    }
}
