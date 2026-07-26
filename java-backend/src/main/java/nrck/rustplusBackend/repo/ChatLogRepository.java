package nrck.rustplusBackend.repo;

import nrck.rustplusBackend.model.ChatLog;
import org.springframework.data.domain.Pageable;
import org.springframework.data.mongodb.repository.MongoRepository;

import java.util.Date;
import java.util.List;

public interface ChatLogRepository extends MongoRepository<ChatLog, String> {
    List<ChatLog> findByBotId(String botId, Pageable pageable);

    // "Load older" paging. Inclusive (<=) on purpose: a strict < would skip
    // rows sharing the boundary row's millisecond; the overlap this produces
    // instead is deduped client-side by id.
    List<ChatLog> findByBotIdAndCreatedAtLessThanEqual(String botId, Date before, Pageable pageable);

    // Deleting a bot must take its transcript with it — otherwise the rows
    // outlive the bot with no owner and nothing that can reach them. Returns the
    // number removed, for the audit log line.
    long deleteByBotId(String botId);
}
