package nrck.rustplusBackend.service;

import nrck.rustplusBackend.Authorities;
import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.bson.Document;
import org.bson.types.ObjectId;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestTemplate;

import java.lang.management.ManagementFactory;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Aggregations for the admin panel. The backend stays the single API the SPA
 * talks to: node-bot runtime stats and bm-gateway ledger stats are proxied
 * through here (both live on the internal compose network), everything else
 * comes straight from Mongo.
 */
@Service
public class AdminService {

    private final BotRepository botRepository;
    private final UserRepository userRepository;
    private final RustPlusService rustPlusService;
    private final RestTemplate restTemplate;
    private final BackendConfig.BotConfig botConfig;
    private final MongoTemplate mongoTemplate;

    @Value("${bm-gateway.url:}")
    private String bmGatewayUrl;

    @org.springframework.beans.factory.annotation.Value("${bm-gateway.key:}")
    private String bmGatewayKey;

    public AdminService(BotRepository botRepository, UserRepository userRepository,
                        RustPlusService rustPlusService, RestTemplate restTemplate,
                        BackendConfig.BotConfig botConfig, MongoTemplate mongoTemplate,
                        nrck.rustplusBackend.analytics.VisitLog visitLog,
                        nrck.rustplusBackend.analytics.VisitCollector visitCollector) {
        this.botRepository = botRepository;
        this.userRepository = userRepository;
        this.rustPlusService = rustPlusService;
        this.restTemplate = restTemplate;
        this.botConfig = botConfig;
        this.mongoTemplate = mongoTemplate;
        this.visitLog = visitLog;
        this.visitCollector = visitCollector;
    }

    private final nrck.rustplusBackend.analytics.VisitLog visitLog;
    private final nrck.rustplusBackend.analytics.VisitCollector visitCollector;

    /** Read cap per day file, so one enormous day cannot stall the admin page. */
    static final int SUMMARY_MAX_BYTES_PER_DAY = 8 * 1024 * 1024;
    static final int SUMMARY_MAX_DAYS = 90;

    /**
     * The visitor picture over the last {@code days} day files.
     *
     * <p>Aggregated on read rather than kept as a running counter on purpose:
     * the files are the source of truth, they are small, and a counter that
     * drifts from the file it claims to summarise is worse than a few hundred
     * milliseconds of folding.
     */
    public Map<String, Object> visitorSummary(int days) {
        if (!visitLog.enabled()) return visitCollector.disabledSummary();
        int window = Math.max(1, Math.min(days, SUMMARY_MAX_DAYS));
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("available", true);
        out.put("days", window);
        out.putAll(nrck.rustplusBackend.analytics.VisitSummary.ofFiles(
                visitLog.recentFiles(window), SUMMARY_MAX_BYTES_PER_DAY));
        return out;
    }

    /**
     * Every bot and user in the system with running state. Deliberately a
     * hand-picked DTO: the bot documents carry Rust+ tokens, which must never
     * leave the backend.
     */
    public ResponseEntity<Map<String, Object>> overview() {
        List<String> running = rustPlusService.getRunningBots();

        List<Map<String, Object>> bots = new ArrayList<>();
        for (RustPlusBot bot : botRepository.findAll()) {
            Map<String, Object> b = new LinkedHashMap<>();
            b.put("id", bot.getId());
            b.put("name", bot.getName());
            b.put("ip", bot.getIp());
            b.put("port", bot.getPort());
            b.put("serverId", bot.getServerId());
            b.put("ownerName", bot.getOwnerName());
            b.put("running", running.contains(bot.getId()));
            b.put("discordBound", bot.getDiscordChannelId() != null && !bot.getDiscordChannelId().isBlank());
            b.put("sharedWith", bot.getAllowedUsers() == null ? 0 : bot.getAllowedUsers().size());
            b.put("trackedCount", bot.getTrackedPlayers() == null ? 0 : bot.getTrackedPlayers().size());
            bots.add(b);
        }

        List<Map<String, Object>> users = new ArrayList<>();
        for (User user : userRepository.findAll()) {
            Map<String, Object> u = new LinkedHashMap<>();
            u.put("id", user.getId());
            u.put("username", user.getUsername());
            u.put("authorities", user.authorityNames());
            u.put("enabled", user.isEnabled());
            // Account creation time, read from the ObjectId rather than a stored
            // field (there is none). Every user id here is Mongo-generated; the
            // guard covers any hand-written legacy id, which just omits the field.
            if (user.getId() != null && ObjectId.isValid(user.getId())) {
                u.put("createdAt", new ObjectId(user.getId()).getDate());
            }
            users.add(u);
        }

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("bots", bots);
        out.put("users", users);
        // The roles the panel may hand out, with their labels — sent rather than
        // hardcoded in the SPA so there is one description of what a role means,
        // and the buttons cannot offer something the backend would refuse.
        out.put("grantableAuthorities", Authorities.GRANTABLE);
        out.put("runningCount", running.size());
        return ResponseEntity.ok(out);
    }

    /** node-bot runtime stats (running bots, ws states, feeds, FCM/Discord). */
    public ResponseEntity<String> runtimeStats() {
        return proxyJson(botConfig.REST_URL() + "/stats", "node-bot");
    }

    /**
     * Live team roster for one bot (online/offline + alive/dead), proxied from
     * the node-bot's existing 1/s team poll — read-only, no chat-cycle contact.
     * Body is JSON null while the bot is down or hasn't polled yet.
     */
    public ResponseEntity<String> botTeam(String botId) {
        return proxyJson(botConfig.REST_URL() + "/bots/team?botId=" + botId, "node-bot");
    }

    /**
     * Paired devices for one bot (admin bot detail), proxied from the node-bot's
     * lazy device scan. Body is JSON null while the bot is down; devices:null
     * while no scan has landed yet.
     */
    public ResponseEntity<String> botDevices(String botId) {
        return proxyJson(botConfig.REST_URL() + "/bots/devices?botId=" + botId, "node-bot");
    }

    /**
     * The two health facts only this process can answer: its own uptime and
     * whether Mongo responds (plus how big the data is). Everything else on the
     * overview's health cards derives from /admin/runtime and /admin/bm.
     */
    public ResponseEntity<Map<String, Object>> health() {
        Map<String, Object> mongo = new LinkedHashMap<>();
        try {
            Document stats = mongoTemplate.executeCommand("{ dbStats: 1 }");
            mongo.put("ok", true);
            Object dataSize = stats.get("dataSize");
            if (dataSize instanceof Number n) {
                mongo.put("dataSizeMb", Math.round(n.doubleValue() / (1024 * 1024) * 10) / 10.0);
            }
        } catch (Exception e) {
            mongo.put("ok", false);
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("uptimeSec", ManagementFactory.getRuntimeMXBean().getUptime() / 1000);
        out.put("mongo", mongo);
        return ResponseEntity.ok(out);
    }

    /** bm-gateway ledger (budget, breaker, counters, recent upstream calls). */
    public ResponseEntity<String> bmStats() {
        if (bmGatewayUrl == null || bmGatewayUrl.isBlank()) {
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE)
                    .contentType(MediaType.APPLICATION_JSON)
                    .body("{\"error\":\"bm-gateway not configured (BM_GATEWAY_URL)\"}");
        }
        return proxyJson(bmGatewayUrl + "/stats", "bm-gateway", bmGatewayKey);
    }

    private ResponseEntity<String> proxyJson(String url, String what) {
        return proxyJson(url, what, null);
    }

    /** {@code gatewayKey} is the bm-gateway shared secret; null for callers that need none. */
    private ResponseEntity<String> proxyJson(String url, String what, String gatewayKey) {
        try {
            String body;
            if (gatewayKey != null && !gatewayKey.isBlank()) {
                org.springframework.http.HttpHeaders headers = new org.springframework.http.HttpHeaders();
                headers.set("x-gateway-key", gatewayKey);
                body = restTemplate.exchange(url, org.springframework.http.HttpMethod.GET,
                        new org.springframework.http.HttpEntity<>(headers), String.class).getBody();
            } else {
                body = restTemplate.getForObject(url, String.class);
            }
            return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON).body(body);
        } catch (Exception e) {
            return ResponseEntity.status(HttpStatus.BAD_GATEWAY)
                    .contentType(MediaType.APPLICATION_JSON)
                    .body("{\"error\":\"" + what + " unreachable\"}");
        }
    }
}
