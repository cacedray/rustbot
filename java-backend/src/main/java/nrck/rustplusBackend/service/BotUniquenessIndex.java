package nrck.rustplusBackend.service;

import nrck.rustplusBackend.model.RustPlusBot;
import org.bson.Document;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.aggregation.Aggregation;
import org.springframework.data.mongodb.core.index.Index;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.stereotype.Component;

import java.util.List;

/**
 * One bot document per (owner, game server), enforced by the database.
 *
 * <p>{@link RustPlusService} serialises pairing per owner and server in this
 * process, which closes the race that creates duplicates. This is the other half:
 * a constraint that does not depend on there being exactly one backend process,
 * and a report when the data cannot carry it yet.
 *
 * <p>It is built HERE rather than by an {@code @Indexed(unique = true)}
 * annotation on purpose. Spring's automatic index creation runs during context
 * refresh and a failure there stops the application from starting — and the index
 * <em>does</em> currently fail, because live data already contains duplicate
 * (ownerId, ip, port) groups from the race this closes. An index that would take
 * production down rather than report a problem is the wrong trade, so this
 * attempts it after startup, logs precisely which groups are blocking it, and
 * leaves the application running either way. Delete the extra documents and the
 * next restart picks the constraint up.
 */
@Component
public class BotUniquenessIndex {

    private static final Logger log = LoggerFactory.getLogger(BotUniquenessIndex.class);

    static final String INDEX_NAME = "owner_ip_port_unique";

    private final MongoTemplate mongoTemplate;

    public BotUniquenessIndex(MongoTemplate mongoTemplate) {
        this.mongoTemplate = mongoTemplate;
    }

    @EventListener(ApplicationReadyEvent.class)
    public void ensureIndex() {
        List<Document> duplicates = duplicateGroups();
        if (!duplicates.isEmpty()) {
            log.warn("{} owner+server group(s) hold more than one bot document, so the {} index "
                            + "cannot be built. Each group is two bots in one team chat, doubling every "
                            + "announcement. Delete the extras and restart to enforce it. Groups: {}",
                    duplicates.size(), INDEX_NAME, duplicates);
            return;
        }
        try {
            mongoTemplate.indexOps(RustPlusBot.class).createIndex(
                    new Index().on("ownerId", org.springframework.data.domain.Sort.Direction.ASC)
                            .on("ip", org.springframework.data.domain.Sort.Direction.ASC)
                            .on("port", org.springframework.data.domain.Sort.Direction.ASC)
                            .named(INDEX_NAME)
                            .unique());
            log.info("bot uniqueness index {} is in place", INDEX_NAME);
        } catch (RuntimeException e) {
            // Never fatal: a missing index costs a constraint, a failed startup
            // costs the service.
            log.warn("could not create the {} index: {}", INDEX_NAME, e.getMessage());
        }
    }

    /** The (ownerId, ip, port) groups holding more than one document. */
    List<Document> duplicateGroups() {
        try {
            return mongoTemplate.aggregate(
                    Aggregation.newAggregation(
                            Aggregation.group("ownerId", "ip", "port").count().as("n"),
                            Aggregation.match(Criteria.where("n").gt(1))),
                    RustPlusBot.class,
                    Document.class).getMappedResults();
        } catch (RuntimeException e) {
            log.warn("duplicate-bot check failed: {}", e.getMessage());
            return List.of();
        }
    }
}
