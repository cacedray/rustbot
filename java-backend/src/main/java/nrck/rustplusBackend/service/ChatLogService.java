package nrck.rustplusBackend.service;

import nrck.rustplusBackend.UsrDetails;
import nrck.rustplusBackend.model.ChatLog;
import nrck.rustplusBackend.model.ChatLogRequest;
import nrck.rustplusBackend.repo.ChatLogRepository;
import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Sort;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.stereotype.Service;

import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Date;
import java.util.List;

/**
 * Per-bot chat transcript for the admin panel. Rows are appended by the
 * node-bot only (service account) and expire via the Mongo TTL index on
 * expiresAt — always the start of the NEXT calendar month, so on the 1st the
 * previous month's transcript drops as a whole.
 */
@Service
public class ChatLogService {

    private static final int DEFAULT_LIMIT = 200;
    private static final int MAX_LIMIT = 500;
    private static final int MAX_MESSAGE_CHARS = 2000; // Discord's own message cap

    private final ChatLogRepository chatLogRepository;

    public ChatLogService(ChatLogRepository chatLogRepository) {
        this.chatLogRepository = chatLogRepository;
    }

    // Only the node-bot may write log rows — bot owners must not be able to
    // forge their bot's transcript (same strict gate as getIdByServerIpAndUserId).
    public ResponseEntity<String> append(Authentication authentication, String botId, ChatLogRequest rq) {
        UsrDetails usr = (UsrDetails) authentication.getPrincipal();
        if (!"server".equals(usr.getUsername())) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
        }
        // botId/rq themselves can't be null here (required @RequestParam/@RequestBody).
        if (rq.getMessage() == null || rq.getMessage().isEmpty() || botId.isEmpty()) {
            return ResponseEntity.badRequest().build();
        }
        String message = rq.getMessage().length() > MAX_MESSAGE_CHARS
                ? rq.getMessage().substring(0, MAX_MESSAGE_CHARS)
                : rq.getMessage();
        Date now = new Date();
        chatLogRepository.save(new ChatLog(null, botId, rq.getKind(), rq.getSender(),
                rq.getSteamId(), message, now, startOfNextMonthUtc(now.toInstant())));
        return ResponseEntity.ok("success");
    }

    // Newest first. `before` (epoch millis) pages backwards through history —
    // inclusive, so same-millisecond boundary rows come back as overlaps (which
    // the client dedupes by id) instead of being skipped. The sort matches the
    // compound index (botId, createdAt desc, _id desc) exactly so pages are
    // index-bound reads, not in-memory sorts.
    public ResponseEntity<List<ChatLog>> recent(String botId, Integer limit, Long before) {
        int n = limit == null ? DEFAULT_LIMIT : Math.max(1, Math.min(limit, MAX_LIMIT));
        Sort sort = Sort.by(Sort.Order.desc("createdAt"), Sort.Order.desc("_id"));
        PageRequest page = PageRequest.of(0, n, sort);
        List<ChatLog> rows = before == null
                ? chatLogRepository.findByBotId(botId, page)
                : chatLogRepository.findByBotIdAndCreatedAtLessThanEqual(botId, new Date(before), page);
        return ResponseEntity.ok(rows);
    }

    // A row written 23:59 UTC on the month's last day expires minutes later —
    // that's the spec ("on the 1st, drop the previous month"), not a bug. UTC
    // keeps the boundary DST-free; Mongo's TTL sweep runs about once a minute.
    static Date startOfNextMonthUtc(Instant now) {
        return Date.from(now.atZone(ZoneOffset.UTC).toLocalDate()
                .withDayOfMonth(1).plusMonths(1)
                .atStartOfDay(ZoneOffset.UTC).toInstant());
    }
}
