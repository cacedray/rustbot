package nrck.rustplusBackend.service;

import com.fasterxml.jackson.databind.JsonNode;
import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.RustPlusEventHandler;
import nrck.rustplusBackend.UsrDetails;
import nrck.rustplusBackend.model.*;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.ChatLogRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.bson.types.ObjectId;
import org.springframework.context.ApplicationEventPublisher;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.event.EventListener;
import org.springframework.core.ParameterizedTypeReference;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.stereotype.Service;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.RestTemplate;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

@Service
public class RustPlusService {

    private static final Logger log = LoggerFactory.getLogger(RustPlusService.class);

    // Deferred server-name fetches (see setServerName) — never on a request thread.
    private final ScheduledExecutorService nameFetchScheduler = Executors.newSingleThreadScheduledExecutor();

    private final BackendConfig.BotConfig botConfig;
    private final RestTemplate restTemplate;
    private final BotRepository botRepository;
    private final UserRepository userRepository;
    private final RustPlusEventHandler rustPlusEventHandler;
    private final CacheService cacheService;
    private final ChatLogRepository chatLogRepository;
    private final RestoreExecutor restoreExecutor;
    private final org.springframework.data.mongodb.core.MongoTemplate mongoTemplate;
    private final BotAccessPolicy accessPolicy;
    private final PresenceService presenceService;
    private final ApplicationEventPublisher eventPublisher;

    /**
     * Optional ceiling on how many bots an account may OWN. <b>Off by default
     * (0 or less = unlimited).</b>
     *
     * <p>It was 10 for five days, added 2026-07-26 when nothing capped anything
     * and owning was the only lever there was. The thing it was defending is the
     * game server's <b>five</b> connection slots per source IP (measured
     * 2026-07-29, see {@code RustPlusBot.MAX_CONNECTIONS_PER_IP}) which every bot
     * on this host shares. But a bot that is not running holds no websocket, no
     * poll and no slot: it is a Mongo document. Once
     * {@code app.max-running-bots-per-user} started capping the half that
     * actually spends those slots, this one was rationing storage.
     *
     * <p>Kept as a switch rather than deleted: if one account ever does create
     * documents in a loop, setting MAX_BOTS_PER_USER is a restart, not a release.
     */
    @Value("${app.max-bots-per-user:0}")
    private int maxBotsPerUser;

    /**
     * Ceiling on how many of an account's bots may be RUNNING at the same time.
     * Owning a bot is free; running one is not, and the cap above (10) was never a
     * meaningful throttle on the scarce thing.
     *
     * <p>Default 4. Overridable per account via {@code User.maxRunningBots}, which
     * is the hook a subscription tier hangs off later.
     *
     * <p>The two paths that hit it behave differently on purpose. A dashboard start
     * is REFUSED with a 409 naming the fix: the person is looking at all their bots
     * and can decide which to stop. A pairing EVICTS: they are in a Rust server
     * expecting the bot to show up, and there is no UI in front of them to answer a
     * refusal with. See {@link RunningBotQuota} for who gives way.
     */
    @Value("${app.max-running-bots-per-user:4}")
    private int maxRunningBotsPerUser;

    public RustPlusService(BackendConfig.BotConfig botConfig, RestTemplate restTemplate, BotRepository botRepository, UserRepository userRepository, RustPlusEventHandler rustPlusEventHandler, CacheService cacheService, ChatLogRepository chatLogRepository, RestoreExecutor restoreExecutor, org.springframework.data.mongodb.core.MongoTemplate mongoTemplate, BotAccessPolicy accessPolicy, PresenceService presenceService, ApplicationEventPublisher eventPublisher) {
        this.botConfig = botConfig;
        this.restTemplate = restTemplate;
        this.botRepository = botRepository;
        this.userRepository = userRepository;
        this.rustPlusEventHandler = rustPlusEventHandler;
        this.cacheService = cacheService;
        this.chatLogRepository = chatLogRepository;
        this.restoreExecutor = restoreExecutor;
        this.mongoTemplate = mongoTemplate;
        this.accessPolicy = accessPolicy;
        this.presenceService = presenceService;
        this.eventPublisher = eventPublisher;
    }

    /**
     * Targeted {@code $set} of one field on a bot document. The node-pushed
     * heartbeat endpoints (tracked players, wipe state, hibernation clock,
     * teamtimes, groups, server name) used to read-modify-{@code save()} the
     * WHOLE document — a heartbeat landing during a user's own edit (say,
     * !adddevice) silently reverted that edit wholesale. A field-scoped update
     * cannot clobber anything but its own field.
     */
    private void setBotField(String botId, String field, Object value) {
        applyToBot(botId, new org.springframework.data.mongodb.core.query.Update().set(field, value));
    }

    /**
     * The same treatment for the USER-side mutations.
     *
     * <p>The heartbeat endpoints were converted above; every mutation a person
     * triggers still did findById -> mutate -> {@code save()} of the whole
     * document, and {@code RustPlusBot} has no {@code @Version}, so a save is a
     * full replace with no optimistic locking. While a bot runs, the node is
     * continuously {@code $set}-ing trackedPlayers, teamLastOnline, deviceGroups,
     * and wipeState on that same document — so anything landing
     * between a user path's read and its save was silently rolled back. Re-pair a
     * running server (routine — every re-pair pushes an FCM notification) and the
     * !track the team added a second ago is gone; two people on a shared bot each
     * run !add and one device vanishes though both were told "saved". stopBot's
     * window even spans a full HTTP round trip to node-bot, during which the
     * node's own teardown writes land and are then overwritten by the stale save.
     */
    private void applyToBot(String botId, org.springframework.data.mongodb.core.query.Update update) {
        mongoTemplate.updateFirst(
                org.springframework.data.mongodb.core.query.Query.query(
                        org.springframework.data.mongodb.core.query.Criteria.where("_id").is(botId)),
                update,
                RustPlusBot.class);
    }

    /**
     * True when a map key is safe to address as a dotted path. Mongo cannot
     * {@code $set} a sub-field whose key contains a dot, and a leading {@code $}
     * is an operator — a device id is a numeric Rust entity id so neither ever
     * happens, but a whole-document write is the honest fallback if one does.
     */
    private static boolean addressableKey(String key) {
        return key != null && !key.isEmpty() && key.indexOf('.') < 0 && key.charAt(0) != '$';
    }

    /**
     * Field-scoped {@code $addToSet}/{@code $pull} on a USER document — the
     * standing-list mutations, same contract and reasoning as
     * {@link #applyToBot}.
     */
    private void applyToUser(String userId, org.springframework.data.mongodb.core.query.Update update) {
        mongoTemplate.updateFirst(
                org.springframework.data.mongodb.core.query.Query.query(
                        org.springframework.data.mongodb.core.query.Criteria.where("_id").is(userId)),
                update,
                User.class);
    }

    /**
     * POST a bot to the node's /bots/start with the owner's command-authority
     * state folded in: the standing lists live on the OWNER's user document,
     * and the node needs them at start (the chat role gate reads them). The
     * carrier fields are {@code @Transient} on the bot, so nothing here ever
     * touches the document.
     */
    private void postStart(RustPlusBot bot, String origin) {
        userRepository.findById(bot.getOwnerId()).ifPresent(owner -> {
            bot.setOwnerSteamId(owner.getSteamId());
            bot.setOwnerDiscordId(owner.getDiscordId());
            bot.setTrustedSteamIds(listOrEmpty(owner.getTrustedSteamIds()));
            bot.setOfficerSteamIds(listOrEmpty(owner.getOfficerSteamIds()));
            bot.setOfficerDiscordIds(officerDiscordIdsOf(owner));
        });
        restTemplate.postForObject(botConfig.REST_URL() + "/bots/start?origin=" + origin, bot, String.class);
    }

    private static List<String> listOrEmpty(List<String> list) {
        return list == null ? List.of() : list;
    }

    /**
     * The linked Discord ids behind the owner's officer steamIds — what lets an
     * officer run !auth from a bound Discord channel. One $in query; officers
     * without an account (or without Discord linked) simply contribute nothing.
     */
    List<String> officerDiscordIdsOf(User owner) {
        List<String> officers = owner.getOfficerSteamIds();
        if (officers == null || officers.isEmpty()) return List.of();
        List<String> ids = new ArrayList<>();
        userRepository.findBySteamIdIn(officers).forEach(u -> {
            if (u.getDiscordId() != null && !u.getDiscordId().isBlank()) ids.add(u.getDiscordId());
        });
        return ids;
    }

    /**
     * Push the owner's current authority state onto every RUNNING bot they
     * have (node-bot merges it live). Called after every standing-list change
     * (in-game grant, friend accept, panel edit) and after a Discord link
     * change. Best-effort per bot: a stopped or unreachable bot picks the
     * state up from its next /bots/start payload instead.
     */
    public void pushAuthStateForOwner(String ownerId) {
        userRepository.findById(ownerId).ifPresent(owner -> {
            Map<String, Object> state = new HashMap<>();
            state.put("ownerSteamId", owner.getSteamId());
            state.put("ownerDiscordId", owner.getDiscordId());
            state.put("trustedSteamIds", listOrEmpty(owner.getTrustedSteamIds()));
            state.put("officerSteamIds", listOrEmpty(owner.getOfficerSteamIds()));
            state.put("officerDiscordIds", officerDiscordIdsOf(owner));
            List<String> running = getRunningBots();
            for (RustPlusBot bot : botRepository.findByOwnerId(ownerId)) {
                if (!running.contains(bot.getId())) continue;
                try {
                    Map<String, Object> body = new HashMap<>(state);
                    body.put("botId", bot.getId());
                    restTemplate.postForObject(botConfig.REST_URL() + "/bots/authState", body, String.class);
                } catch (Exception e) {
                    log.warn("auth-state push to bot {} failed: {}", bot.getId(), e.getMessage());
                }
            }
        });
    }

    /**
     * Checked only on the paths that create a NEW bot — re-pairing an existing
     * server refreshes its credentials and must keep working at the limit, or
     * hitting the cap would break the bots a user already has.
     */
    private boolean atBotLimit(String ownerId) {
        // Unlimited is the default, and it short-circuits before the count query:
        // pair as many servers as you like, then choose which four run.
        if (maxBotsPerUser <= 0) return false;
        long owned = botRepository.countByOwnerId(ownerId);
        if (owned < maxBotsPerUser) return false;
        log.warn("bot creation refused for owner {}: at the {}-bot limit", ownerId, maxBotsPerUser);
        return true;
    }

    private ResponseEntity<?> botLimitResponse() {
        return ResponseEntity.status(HttpStatus.CONFLICT)
                .body("You already have the maximum of " + maxBotsPerUser
                        + " servers. Delete one before pairing another.");
    }

    /** This account's concurrent-running ceiling: its own override, else the stack default. */
    public int runningLimitFor(User user) {
        Integer own = user == null ? null : user.getMaxRunningBots();
        return own != null && own > 0 ? own : maxRunningBotsPerUser;
    }

    private int runningLimitForOwner(String ownerId) {
        return runningLimitFor(userRepository.findById(ownerId).orElse(null));
    }

    /**
     * The owner's currently-running bots, excluding the one being started.
     *
     * <p>Owner-scoped, not caller-scoped: a bot spends its OWNER's quota no matter
     * who pressed the button (a user it was shared with, or an admin from the
     * panel), because the owner is who the resources belong to. Excluding the
     * subject is what makes a re-start of an already-running bot a no-op here
     * instead of a self-eviction.
     *
     * <p>Reads the desired-running set ({@link #getRunningBots()}, cache then Mongo)
     * rather than asking the node-bot, so nothing on this path blocks on HTTP.
     */
    private List<RustPlusBot> runningOwnedBy(String ownerId, String excludeBotId) {
        List<String> running = getRunningBots();
        return botRepository.findByOwnerId(ownerId).stream()
                .filter(bot -> !bot.getId().equals(excludeBotId))
                .filter(bot -> running.contains(bot.getId()))
                .toList();
    }

    // The 409 body IS the dialog text the dashboard shows. Say the number, and say
    // what to do about it.
    private String runningLimitMessage(int limit, boolean callerOwnsIt) {
        if (callerOwnsIt) {
            return "You already have " + limit + " bots running, which is your limit. "
                    + "Stop one of them and this one can start.";
        }
        return "The owner of this bot already has " + limit + " bots running, which is their limit. "
                + "One of theirs has to stop before this one can start.";
    }

    /**
     * Free a slot for a bot that is about to start from a PAIRING, stopping the
     * sleepiest running bot of that owner (see {@link RunningBotQuota}).
     *
     * <p>A loop rather than a single stop, because the limit can be crossed by more
     * than one: lowering {@code app.max-running-bots-per-user}, or a tier downgrade,
     * leaves accounts above their new ceiling and the next pairing is where that
     * gets reconciled. Normally it evicts exactly one bot, or none.
     */
    private void makeRoomForPairing(String ownerId, String newBotId) {
        int limit = runningLimitForOwner(ownerId);
        List<RustPlusBot> running = new ArrayList<>(runningOwnedBy(ownerId, newBotId));
        long now = System.currentTimeMillis();
        while (running.size() >= limit) {
            Optional<RustPlusBot> candidate = RunningBotQuota.evictionCandidate(running, now);
            if (candidate.isEmpty()) break;
            RustPlusBot victim = candidate.get();
            log.info("pairing of bot {} needs a slot: owner {} runs {} of {} bots, stopping {} ({}) - {}",
                    newBotId, ownerId, running.size(), limit, victim.getId(),
                    victim.getName() == null ? victim.getIp() : victim.getName(),
                    RunningBotQuota.isHibernating(victim, now) ? "hibernating" : "oldest running");
            stopBotRuntime(victim);
            running.remove(victim);
        }
    }

    /**
     * Stop a bot with <b>no authorization check</b> — callers own that. Used by the
     * pairing eviction, where the decision was made on the owner's behalf.
     *
     * <p>Writes the flag with a field-scoped update rather than {@code save()}: the
     * document was read before the node-bot's stop landed, and a whole-document
     * write would take a concurrent heartbeat's fields back with it.
     */
    private void stopBotRuntime(RustPlusBot bot) {
        try {
            restTemplate.postForObject(
                    botConfig.REST_URL() + "/bots" + "/stop?botId=" + bot.getId(), "", String.class);
        } catch (Exception e) {
            // An unreachable node-bot must not block the pairing that needed the
            // slot. Marking it stopped is still right: the restore pass only
            // re-starts bots whose flag says running.
            log.warn("stopping bot {} to free a slot failed ({}) - marking it stopped anyway",
                    bot.getId(), e.getMessage());
        }
        cacheService.removeBot(bot.getId());
        setBotField(bot.getId(), "running", false);
        // A stopped bot's team poll is gone — its presence sightings die too.
        presenceService.dropBot(bot.getId());
    }

    /**
     * Serialises pairing per (owner, server). Deduping a re-pair is check-then-act
     * — {@link #refreshExistingBot} looks for a matching ip:port and
     * {@link #persistAndStartNewBot} mints a document when it finds none — and
     * nothing in Mongo enforces one document per owner and server.
     *
     * <p>Two pairing pushes for the same server arriving together (FCM
     * double-delivery is documented behaviour, and tapping "pair" twice in the
     * Companion app does it too) therefore both found nothing and both created a
     * bot: two documents, both {@code running}, both holding a live Rust+ socket
     * in the SAME team chat. Every announcement and every !command reply doubles
     * — the historical "stacked duplicate instances" failure — and the twin eats
     * one of the owner's four running slots and one of the game server's five
     * per-IP connection slots until somebody deletes it by hand. The one-per-team
     * guard does not catch it: it is deliberately fail-open and reads the node's
     * live team poll, which a bot started milliseconds ago does not have yet.
     *
     * <p>One key per owner+server, so pairings for different servers still run
     * concurrently. The map is bounded by the number of real bots.
     */
    private final java.util.concurrent.ConcurrentMap<String, Object> pairingLocks =
            new java.util.concurrent.ConcurrentHashMap<>();

    private Object pairingLock(String ownerId, RustPlusBot bot) {
        return pairingLocks.computeIfAbsent(
                ownerId + "|" + bot.getIp() + "|" + bot.getPort(), key -> new Object());
    }

    public ResponseEntity<?> createNewBot(Authentication auth, RustPlusBot bot) {
        UsrDetails usrDetails = (UsrDetails) auth.getPrincipal();
        //TODO: Maybe check if bot is correct syntax

        synchronized (pairingLock(usrDetails.usrId(), bot)) {
            if (refreshExistingBot(usrDetails.usrId(), bot)) return ResponseEntity.ok().build();
            if (atBotLimit(usrDetails.usrId())) return botLimitResponse();
            persistAndStartNewBot(bot, usrDetails.usrId(), usrDetails.getUsername());
            return ResponseEntity.ok().build();
        }
    }

    /**
     * For Autoparing only callable by Server user
     *
     * @param auth auth
     * @param bot bot
     * @param userId userId of the user who created the bot
     * @return just succes or not
     */
    public ResponseEntity<?> createNewBot(Authentication auth, RustPlusBot bot, String userId) {
        UsrDetails usrDetails = (UsrDetails) auth.getPrincipal();
        if (!usrDetails.getUsername().equals("server")) return ResponseEntity.status(HttpStatus.FORBIDDEN).build();

        return userRepository.findById(userId).map(user -> {
            // This is the FCM path — the one a double-delivered pairing push
            // actually arrives on. See pairingLock.
            synchronized (pairingLock(user.getId(), bot)) {
                if (refreshExistingBot(user.getId(), bot)) return ResponseEntity.ok().build();
                if (atBotLimit(user.getId())) return botLimitResponse();
                persistAndStartNewBot(bot, user.getId(), user.getUsername());
                return ResponseEntity.ok().build();
            }
        }).orElse(ResponseEntity.notFound().build());
    }

    // Shared tail of both create paths: persist with running=true (so a backend
    // restart recovers it), seed the cache, start it on the node, fetch the name.
    // One-per-team rule: pairing still creates the document, but it stays
    // STOPPED when the user's team already has a running bot on this server —
    // the UI start explains; auto-starting here would put a second bot in the
    // same team chat.
    private void persistAndStartNewBot(RustPlusBot bot, String ownerId, String ownerName) {
        bot.setAllowedUsers(new ArrayList<>());
        bot.setOwnerId(ownerId);
        bot.setOwnerName(ownerName);
        bot.setId(new ObjectId().toString());

        Optional<RustPlusBot> blocker = teamRuleBlocker(ownerId, bot.getIp(), bot.getPort(), bot.getId());
        if (blocker.isPresent()) {
            // The name normally arrives via the started bot's socket; a bot that
            // never starts would sit unnamed, so borrow the running twin's.
            if (bot.getName() == null || bot.getName().isBlank()) bot.setName(blocker.get().getName());
            bot.setRunning(false);
            botRepository.save(bot);
            log.info("new bot {} created from pairing ({}:{} owner {}) but NOT auto-started: " +
                            "running bot {} already covers this team (one Rustbot per team)",
                    bot.getId(), bot.getIp(), bot.getPort(), ownerName, blocker.get().getId());
            // No node start -> no status push -> tell dashboards ourselves.
            webSocketUpdate();
            return;
        }

        // Room for one more? At the running limit the sleepiest of this owner's
        // bots gives up its slot rather than the pairing being refused: whoever
        // paired is standing in a Rust server waiting for the bot, with no UI in
        // front of them to answer a refusal with.
        makeRoomForPairing(ownerId, bot.getId());

        bot.setRunning(true);
        bot.setLastStartedAt(System.currentTimeMillis());
        botRepository.save(bot);
        cacheService.addRunningBot(bot.getId());

        log.info("new bot {} created from pairing: {}:{} owner {}",
                bot.getId(), bot.getIp(), bot.getPort(), ownerName);
        postStart(bot, "fcm");

        setServerName(bot.getId());
    }

    /**
     * Pairing the same server twice must not create a second bot (every re-pair
     * pushes a fresh FCM pairing notification). If this owner already has a bot
     * for ip:port, refresh its credentials (a re-pair issues a new playerToken),
     * persist and (re)start it — the node side tears down a running instance
     * whose credentials changed. Returns true when an existing bot was reused.
     */
    private boolean refreshExistingBot(String ownerId, RustPlusBot incoming) {
        return botRepository.findByOwnerId(ownerId).stream()
                .filter(b -> Objects.equals(b.getIp(), incoming.getIp())
                        && Objects.equals(b.getPort(), incoming.getPort()))
                .findFirst()
                .map(existing -> {
                    log.info("re-pairing of {}:{} refreshes existing bot {} (owner {})",
                            incoming.getIp(), incoming.getPort(), existing.getId(), ownerId);
                    // Credential refresh only. This runs on every re-pair of a
                    // RUNNING bot, whose document the node is actively writing to.
                    existing.setSteam(incoming.getSteam());
                    existing.setToken(incoming.getToken());
                    applyToBot(existing.getId(), new org.springframework.data.mongodb.core.query.Update()
                            .set("steam", incoming.getSteam())
                            .set("token", incoming.getToken()));

                    // One-per-team rule, but only for a bot that is NOT already
                    // running: a re-pair of a running bot is a credential
                    // refresh of the team's existing presence, not a second one.
                    boolean alreadyRunning = getRunningBots().contains(existing.getId());
                    if (!alreadyRunning) {
                        Optional<RustPlusBot> blocker =
                                teamRuleBlocker(ownerId, existing.getIp(), existing.getPort(), existing.getId());
                        if (blocker.isPresent()) {
                            existing.setRunning(false);
                            setBotField(existing.getId(), "running", false);
                            log.info("re-pairing refreshed credentials of bot {} but did NOT start it: " +
                                            "running bot {} already covers this team (one Rustbot per team)",
                                    existing.getId(), blocker.get().getId());
                            webSocketUpdate();
                            return true;
                        }
                        // Same eviction as a first-time pairing — this bot is about
                        // to join the running set and needs a slot for it. A
                        // re-pair of an ALREADY running bot changes no count, so it
                        // must not cost anyone theirs.
                        makeRoomForPairing(ownerId, existing.getId());
                        existing.setLastStartedAt(System.currentTimeMillis());
                        setBotField(existing.getId(), "lastStartedAt", existing.getLastStartedAt());
                    }

                    existing.setRunning(true);
                    setBotField(existing.getId(), "running", true);
                    cacheService.addRunningBot(existing.getId());
                    postStart(existing, "fcm");
                    return true;
                })
                .orElse(false);
    }


    /**
     * One-Rustbot-per-team rule: a bot must not START while another RUNNING bot
     * on the same game server already has this user's Steam account in its live
     * team — two bots in one team chat double every announcement and reply.
     *
     * <p>Pairing/creation stays allowed (the document is persisted, credentials
     * refresh), only the start is withheld; the UI start answers 409 with the
     * reason. Returns the blocking bot, or empty when the start may proceed.
     *
     * <p>Deliberately FAIL-OPEN: no steamId on the account (legacy password
     * users — allowed to bypass for now), no candidates, an unreachable
     * node-bot, or a candidate without a team poll yet all mean "don't block".
     * A wrongly-refused start locks a user out; a wrongly-allowed one merely
     * recreates today's status quo.
     */
    private Optional<RustPlusBot> teamRuleBlocker(String userId, String ip, String port, String excludeBotId) {
        String steamId = userRepository.findById(userId).map(User::getSteamId).orElse(null);
        if (steamId == null || steamId.isBlank()) return Optional.empty();
        List<String> running = getRunningBots();
        List<RustPlusBot> candidates = botRepository.findByIpAndPort(ip, port).stream()
                .filter(bot -> !bot.getId().equals(excludeBotId))
                .filter(bot -> running.contains(bot.getId()))
                .toList();
        Set<String> inTeam = botsWithTeamMember(steamId, candidates);
        return candidates.stream()
                .filter(bot -> inTeam.contains(bot.getId()))
                .findFirst();
    }

    /**
     * "Which of these running bots has this Steam account in its live team?" —
     * ONE call to the node-bot for the whole candidate list.
     *
     * <p>This used to be a per-candidate {@code GET /bots/team}: a blocking HTTP
     * call each, on the request thread, with a 15s read timeout apiece. On a
     * busy game server that was up to twenty sequential calls for a single FCM
     * alarm — and alarms are precisely what users want to be instant. The node
     * answers from the team poll's in-memory state either way, so batching costs
     * it nothing and removes the fan-out entirely.
     *
     * <p>Still FAIL-OPEN, deliberately: an unreachable node-bot returns "nobody
     * matched", which lets the start proceed and the FCM event fall back to the
     * owner path. A wrongly-refused start locks a user out; a wrongly-allowed
     * one merely recreates the status quo from before the rule existed.
     */
    private Set<String> botsWithTeamMember(String steamId, List<RustPlusBot> candidates) {
        if (candidates.isEmpty()) return Set.of();
        List<String> botIds = candidates.stream().map(RustPlusBot::getId).toList();
        try {
            JsonNode answer = restTemplate.postForObject(
                    botConfig.REST_URL() + "/bots/teamMatch",
                    Map.of("steamId", steamId, "botIds", botIds),
                    JsonNode.class);
            if (answer == null || !answer.has("matches")) return Set.of();
            Set<String> matches = new LinkedHashSet<>();
            for (JsonNode id : answer.get("matches")) matches.add(id.asText());
            return matches;
        } catch (Exception e) {
            log.warn("team match against {} bot(s) failed ({}) - treating as no match",
                    botIds.size(), e.getMessage());
            return Set.of();
        }
    }

    /**
     * FCM-event fallback of the one-per-team world: the RUNNING bot on this
     * game server whose live team contains the user's Steam account. A
     * teammate's device pairing or alarm belongs in the team's bot flow —
     * team membership, not dashboard sharing, is what puts them in the same
     * team chat. Only consulted when the user has no running accessible bot
     * for the server, so the common owner path costs nothing extra. Legacy
     * accounts without a steamId can't be matched and simply don't fall back.
     */
    private Optional<String> teamBotFor(User user, String serverIp, String serverPort) {
        String steamId = user.getSteamId();
        if (steamId == null || steamId.isBlank()) return Optional.empty();
        // Was findByRunningTrue() — every running bot in the system, dragged back
        // and filtered in Java on the alarm path. The server is the selective
        // part of the question and is now indexed, so ask Mongo for it.
        List<RustPlusBot> candidates = (serverPort == null || serverPort.isBlank()
                ? botRepository.findByIp(serverIp)
                : botRepository.findByIpAndPort(serverIp, serverPort))
                .stream()
                .filter(RustPlusBot::isRunning)
                .toList();
        Set<String> inTeam = botsWithTeamMember(steamId, candidates);
        return candidates.stream()
                .map(RustPlusBot::getId)
                .filter(inTeam::contains)
                .findFirst();
    }

    // The 409 body IS the user-facing dialog text — say what to do, not just no.
    private String teamRuleMessage(RustPlusBot runningBot, String userId) {
        String name = runningBot.getName() != null && !runningBot.getName().isBlank()
                ? runningBot.getName()
                : runningBot.getIp() + ":" + runningBot.getPort();
        boolean shared = userId.equals(runningBot.getOwnerId())
                || (runningBot.getAllowedUsers() != null && runningBot.getAllowedUsers().contains(userId));
        if (shared) {
            return "Your team already has a running Rustbot on \"" + name + "\" (owner "
                    + runningBot.getOwnerName() + ") and you have access to it. "
                    + "Two bots in one team chat double every announcement - use that one.";
        }
        return "Someone in your team is already running a Rustbot on \"" + name + "\" (owner "
                + runningBot.getOwnerName() + "). Ask them to share it with you, "
                + "or start yours once theirs is stopped or you left the team.";
    }

    /**
     * The bot only knows the server's name once its Rust+ socket is up, so fetch it
     * OFF the request thread after a short delay. (This used to Thread.sleep(2000)
     * on the HTTP worker — every bot creation blocked a request thread for 2s — and
     * a fetch error failed the whole create request even though the bot was already
     * saved and started.) The node-bot also pushes the name itself on connect
     * (updateName), so this is only the fallback when that push loses the race.
     */
    public void setServerName(String botId) {
        nameFetchScheduler.schedule(() -> {
            try {
                String serverName = Objects.requireNonNull(
                        restTemplate.getForObject(botConfig.REST_URL() + "/bots" + "/name?botId=" + botId, String.class))
                        .replaceAll("^\"|\"$", "");
                if (serverName.isBlank()) {
                    return;
                }
                setBotField(botId, "name", serverName);
            } catch (HttpClientErrorException.NotFound e) {
                // No name yet: the bot's first getInfo usually takes longer than
                // these 3 seconds. Not an error — updateName pushes it later.
            } catch (Exception e) {
                log.warn("server-name fetch for bot {} failed: {}", botId, e.getMessage());
            }
        }, 3, TimeUnit.SECONDS);
    }

    //TODO: Trigger Websocket event for the added user if he has an active session
    public ResponseEntity<String> addUserToBot(Authentication auth, String botId, String username) {
        return isBotOwner(auth, botId)
                .map(bot -> userRepository.findByUsername(username).map(user -> {
                    // $addToSet, not a whole-document save: the owner already has
                    // access, and set semantics make a double click a no-op
                    // rather than a duplicate entry.
                    if (!user.getId().equals(bot.getOwnerId())) {
                        applyToBot(botId, new org.springframework.data.mongodb.core.query.Update().addToSet("allowedUsers", user.getId()));
                    }
                    // The recipient's dashboard has to learn about it. This used
                    // to ride the fleet-wide broadcast by accident; narrowing that
                    // to the account that asked (so one client could not make the
                    // server rebuild the list for everybody) removed the only push
                    // these paths ever had, and a freshly shared bot simply did
                    // not appear until the recipient reconnected.
                    pushBotListTo(user.getUsername());
                    return ResponseEntity.ok("success");
                }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build()))
                .orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    //TODO: Trigger Websocket event for the added user if he has an active session
    public ResponseEntity<String> removeUserFromBot(Authentication auth, String botId, String username) {
        return isBotOwner(auth, botId)
                .map(bot -> userRepository.findByUsername(username).map(user -> {
                    applyToBot(botId, new org.springframework.data.mongodb.core.query.Update().pull("allowedUsers", user.getId()));
                    pushBotListTo(user.getUsername());
                    return ResponseEntity.ok("success");
                }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build()))
                .orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    public ResponseEntity<?> startBot(Authentication auth, String botId) {
        // canPower: owner, admin, or an OFFICER with view access — a start
        // reconnects a real team's bot and announces in their chat, so plain
        // viewers (and merely-trusted friends) don't get the switch.
        return botForCanPower(auth, botId).map(bot -> {
            UsrDetails usrDetails = (UsrDetails) auth.getPrincipal();
            // One-per-team rule: refuse with the reason in the body — the web
            // shows this text verbatim. Checked on every UI start (not just
            // creation) so "their bot stopped / I left the team" self-resolves.
            Optional<RustPlusBot> blocker =
                    teamRuleBlocker(usrDetails.usrId(), bot.getIp(), bot.getPort(), bot.getId());
            if (blocker.isPresent()) {
                log.info("start bot {} refused for {}: running bot {} already covers this team",
                        botId, usrDetails.getUsername(), blocker.get().getId());
                return ResponseEntity.status(HttpStatus.CONFLICT)
                        .body(teamRuleMessage(blocker.get(), usrDetails.usrId()));
            }
            // Running-bot ceiling. A refusal, not the pairing path's eviction:
            // someone at a dashboard can see every bot they own and pick which one
            // to stop, and silently killing one out from under them there would be
            // a worse answer than "no".
            int runningLimit = runningLimitForOwner(bot.getOwnerId());
            List<RustPlusBot> ownerRunning = runningOwnedBy(bot.getOwnerId(), bot.getId());
            if (ownerRunning.size() >= runningLimit) {
                log.info("start bot {} refused for {}: owner {} already runs {} of {} bots",
                        botId, usrDetails.getUsername(), bot.getOwnerId(),
                        ownerRunning.size(), runningLimit);
                return ResponseEntity.status(HttpStatus.CONFLICT)
                        .body(runningLimitMessage(runningLimit,
                                usrDetails.usrId().equals(bot.getOwnerId())));
            }
            // origin rides along so the node-bot log can name the cause of a start.
            // Every start looks the same in team chat ("Rustbot started!"), and telling
            // a dashboard press from an arriving pairing is exactly what a pairing
            // investigation needs first.
            log.info("start bot {} requested via UI by {}", botId,
                    ((UsrDetails) auth.getPrincipal()).getUsername());
            postStart(bot, "ui");
            cacheService.addRunningBot(botId);
            // Persist desired-running so the set survives a backend restart (#8).
            // Two fields, not the whole document: the read above happened before
            // a full HTTP round trip to node-bot, and the node writes to this
            // same document while it starts.
            applyToBot(botId, new org.springframework.data.mongodb.core.query.Update()
                    .set("running", true)
                    .set("lastStartedAt", System.currentTimeMillis()));
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    //For starting cached bots on bot manager restart
    public void startBot(String botId) {
        botRepository.findById(botId).ifPresent(bot -> {
            log.info("restoring bot {} ({}) after node-bot reconnect", botId, bot.getIp());
            postStart(bot, "restore");
        });
    }

    /**
     * Restart every bot that should be running, after node-bot reconnects.
     *
     * <p>Fanned out with bounded concurrency: this was a sequential loop of HTTP
     * calls on the connector's single thread, so one slow start delayed every bot
     * behind it — at the exact moment the whole fleet is trying to come back.
     */
    public void restoreRunningBots() {
        List<String> botIds = getRunningBots();
        List<Runnable> tasks = new ArrayList<>(botIds.size());
        for (String botId : botIds) {
            tasks.add(() -> {
                try {
                    startBot(botId);
                } catch (Exception e) {
                    log.warn("restore of bot {} failed: {}", botId, e.getMessage());
                }
            });
        }
        restoreExecutor.runAll("bot", tasks);
    }

    public ResponseEntity<?> stopBot(Authentication auth, String botId) {
        return botForCanPower(auth, botId).map(bot -> {
            String response = restTemplate.postForObject(botConfig.REST_URL() + "/bots" + "/stop?botId=" + bot.getId(),"", String.class);
            cacheService.removeBot(botId);
            // Clear desired-running so a backend restart won't re-start a stopped bot (#8).
            // Field-scoped: the node's teardown-time writes land inside the stop
            // round trip above, and a whole-document save would undo them.
            setBotField(botId, "running", false);
            presenceService.dropBot(botId);
            return ResponseEntity.ok(response);
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    public ResponseEntity<String> deleteBot(Authentication auth, String botId) {
        return isBotOwner(auth, botId).map(bot -> {
            purgeBot(botId, ((UsrDetails) auth.getPrincipal()).getUsername());
            // After the delete, so dashboards refresh onto the new state rather
            // than the one being torn down.
            webSocketUpdate();
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    /**
     * Complete teardown of one bot: runtime, cache entry, transcript, document.
     *
     * <p><b>No authorization check</b> — callers do that. Shared with the account
     * deletion cascade, which has already established the right to remove
     * everything this user owns.
     *
     * <p>The stop comes first, and used to not exist at all: deleting only the
     * document left the node-bot holding the websocket, every timer, the tracker
     * poll and the shared MarkerFeed subscription forever — announcing into a team
     * chat for a bot its owner deleted, spending that game server's per-IP Rust+
     * budget, and still counted healthy, with no document left to find it by.
     */
    public void purgeBot(String botId, String actor) {
        try {
            restTemplate.postForObject(
                    botConfig.REST_URL() + "/bots" + "/stop?botId=" + botId, "", String.class);
        } catch (Exception e) {
            // An unreachable node-bot must not make a bot undeletable, and
            // proceeding leaks nothing: restore only starts bots that still
            // have a document, so this one cannot come back on its own.
            log.warn("stop for deleted bot {} failed ({}) - deleting anyway", botId, e.getMessage());
        }
        cacheService.removeBot(botId);
        presenceService.dropBot(botId);

        long purgedRows = chatLogRepository.deleteByBotId(botId);
        botRepository.deleteById(botId);
        log.info("bot {} deleted by {} ({} chat rows purged)", botId, actor, purgedRows);
    }

    /** Bots this user owns — the account-deletion cascade's work list. */
    public List<RustPlusBot> botsOwnedBy(String userId) {
        return botRepository.findByOwnerId(userId);
    }

    /** Other people's bots this user has been granted access to. */
    public List<RustPlusBot> botsSharedWith(String userId) {
        return botRepository.findByAllowedUsersContaining(userId);
    }

    /** Revoke a user's access to a bot they don't own (deletion cascade). */
    public void revokeSharedAccess(RustPlusBot bot, String userId) {
        bot.removeAllowedUser(userId);
        applyToBot(bot.getId(),
                new org.springframework.data.mongodb.core.query.Update().pull("allowedUsers", userId));
    }

    /** Let the deletion cascade push one websocket refresh at the end. */
    public void notifyBotListChanged() {
        webSocketUpdate();
    }

    // Role-based gates (BotAccessPolicy is the one statement of the rules):
    //   view  — owner / whitelist / admin / sticky friend-trust-admin share /
    //           wipe-auth while on the live team: the read surfaces.
    //   input — owner / admin / viewer on the owner's standing list: switches,
    //           chat, track-group edits.
    //   power — owner / admin / OFFICER: start and stop only.
    private Optional<RustPlusBot> botForCanView(Authentication auth, String botId) {
        return botForPolicy(auth, botId, accessPolicy::canView);
    }

    private Optional<RustPlusBot> botForCanInput(Authentication auth, String botId) {
        return botForPolicy(auth, botId, accessPolicy::canInput);
    }

    private Optional<RustPlusBot> botForCanPower(Authentication auth, String botId) {
        return botForPolicy(auth, botId, accessPolicy::canPower);
    }

    private Optional<RustPlusBot> botForPolicy(Authentication auth, String botId,
                                               java.util.function.BiPredicate<RustPlusBot, User> allowed) {
        UsrDetails usrDetails = (UsrDetails) auth.getPrincipal();
        return userRepository.findById(usrDetails.usrId()).flatMap(user ->
                botRepository.findById(botId).filter(bot -> allowed.test(bot, user)));
    }

    private boolean isAdmin(UsrDetails usrDetails) {
        return usrDetails.getAuthorities() != null && usrDetails.getAuthorities().stream()
                .anyMatch(a -> "admin".equals(a.getAuthority()));
    }

    // The node-bot's service account (see StartupBootstrap) — it operates on ANY
    // bot (device maintenance, wipe purges, FCM routing), so it bypasses the
    // per-bot access check below.
    private boolean isServiceAccount(UsrDetails usrDetails) {
        return "server".equals(usrDetails.getUsername());
    }

    // Access gate for the bot-scoped data endpoints (devices/wipe state/tracked
    // players/name/channel): service account, admins, and users with bot access.
    // Before this, ANY authenticated user could read/write any bot's data by id.
    private Optional<RustPlusBot> botForServiceOrAccess(Authentication auth, String botId) {
        UsrDetails usrDetails = (UsrDetails) auth.getPrincipal();
        return botRepository.findById(botId)
                .filter(bot -> isServiceAccount(usrDetails)
                        || isAdmin(usrDetails)
                        || bot.hasAccess(usrDetails.usrId()));
    }

    private Optional<RustPlusBot> isBotOwner(Authentication auth, String botId) {
        UsrDetails usrDetails = (UsrDetails) auth.getPrincipal();
        return botRepository.findById(botId).filter(bot -> bot.isBotOwner(usrDetails.usrId()));
    }

    /**
     * Owned plus whitelisted bots — the FCM routing's work list. Deliberately
     * WITHOUT the friend-share below: a friend's dashboard view must not start
     * attracting that friend's pairings and alarms (the team-member fallback
     * already routes those).
     */
    private List<RustPlusBot> accessibleBots(String userId) {
        List<RustPlusBot> bots = new ArrayList<>(botRepository.findByOwnerId(userId));
        bots.addAll(botRepository.findByAllowedUsersContaining(userId));
        return bots;
    }

    /**
     * Dashboard list candidates: owned + whitelisted + sticky shares + bots
     * whose stored roster currently contains this steamId (live friend/trust
     * path before the first sticky write, and wipe-auth while on the team).
     * {@link BotAccessPolicy#canView} is the filter; this is only the query.
     */
    private List<RustPlusBot> visibleBotCandidates(User user) {
        java.util.LinkedHashMap<String, RustPlusBot> bots = new java.util.LinkedHashMap<>();
        for (RustPlusBot bot : accessibleBots(user.getId())) bots.putIfAbsent(bot.getId(), bot);
        if (user.getSteamId() != null) {
            for (RustPlusBot bot : botRepository.findByDashboardShareSteamIdsContaining(user.getSteamId())) {
                bots.putIfAbsent(bot.getId(), bot);
            }
            for (RustPlusBot bot : botRepository.findByTeamSteamIdsContaining(user.getSteamId())) {
                bots.putIfAbsent(bot.getId(), bot);
            }
        }
        return new ArrayList<>(bots.values());
    }

    /**
     * Builds the BotData list sent to a user: which they own, and what the
     * role ACL lets them do on each (the web disables controls off canInput /
     * canPower). Owners are prefetched in one $in query — the policy checks
     * would otherwise be a findById per bot per status fan-out.
     */
    private List<BotData> buildBotDataForUser(User user, List<String> runningBots) {
        Set<String> friendIds = accessPolicy.friendIdsOf(user.getId());
        List<RustPlusBot> candidates = visibleBotCandidates(user);
        Map<String, User> owners = new HashMap<>();
        userRepository.findAllById(candidates.stream().map(RustPlusBot::getOwnerId).distinct().toList())
                .forEach(owner -> owners.put(owner.getId(), owner));
        List<BotData> bots = new ArrayList<>();
        for (RustPlusBot bot : candidates) {
            User owner = owners.get(bot.getOwnerId());
            if (!accessPolicy.canView(bot, user, owner, friendIds)) continue;
            bots.add(new BotData(bot, getAddedUsers(bot),
                    runningBots.contains(bot.getId()),
                    bot.isBotOwner(user.getId()),
                    accessPolicy.canInput(bot, user, owner, friendIds),
                    accessPolicy.canPower(bot, user, owner, friendIds)));
        }
        return bots;
    }

    /*
     * Gets all running bot. ->
     */
    public void handleBotUpdate(List<String> updates) {
        rustPlusEventHandler.getAllConnectedUsers().forEach(username ->
                userRepository.findByUsername(username).ifPresent(user ->
                        rustPlusEventHandler.sendStatusUpdateToUser(username, buildBotDataForUser(user, updates))));
    }

    /**
     * What this account is allowed: how many servers it may pair, and how many of
     * them may run at once. The dashboard header counts its own running bots and
     * needs the second number to show "2 of 4 running"; it is per account rather
     * than global, so it cannot be a constant in the frontend.
     *
     * <p>{@code maxBots} is null when pairing is unlimited, which is the default.
     * A HashMap rather than Map.of for exactly that reason: Map.of throws on a
     * null value, so the "no limit" case cannot be expressed with it.
     */
    public ResponseEntity<?> getLimits(Authentication authentication) {
        UsrDetails usrDetails = (UsrDetails) authentication.getPrincipal();
        User user = userRepository.findById(usrDetails.usrId()).orElse(null);
        Map<String, Object> limits = new HashMap<>();
        limits.put("maxBots", maxBotsPerUser > 0 ? maxBotsPerUser : null);
        limits.put("maxRunningBots", runningLimitFor(user));
        return ResponseEntity.ok(limits);
    }

    private List<String> getAddedUsers(RustPlusBot rustPlusBot) {
        // One $in query instead of a findById per shared user — this runs per
        // bot per status fan-out, so the N+1 multiplied into every push.
        List<String> addedUserNames = new ArrayList<>();
        if (rustPlusBot.getAllowedUsers() == null || rustPlusBot.getAllowedUsers().isEmpty()) {
            return addedUserNames;
        }
        userRepository.findAllById(rustPlusBot.getAllowedUsers())
                .forEach(user -> addedUserNames.add(user.getUsername()));
        return addedUserNames;
    }

    public ResponseEntity<LoginResponse> loginResponse(String jwt, String username) {
        List<BotData> bots = new ArrayList<>();
        List<String> permissions = new ArrayList<>();
        // Real running states in the login payload — List.of() made every bot
        // render as stopped until the first websocket push corrected it.
        final List<String> runningBots = getRunning();
        userRepository.findByUsername(username).ifPresent(user -> {
            bots.addAll(buildBotDataForUser(user, runningBots));
            if (user.getGrantedAuthorities() != null) {
                user.getGrantedAuthorities().forEach(a -> permissions.add(a.getAuthority()));
            }
        });
        return ResponseEntity.ok(new LoginResponse(jwt, username, bots, permissions));
    }

    public ResponseEntity<String> addDevice(Authentication authentication, String botId, RustDevice device) {
        return botForServiceOrAccess(authentication, botId).map(bot -> {
            bot.addDevice(device);
            // One key, so two people running !add for different devices at the
            // same moment both keep theirs. Before this, one silently lost.
            if (addressableKey(device.getDeviceId())) {
                setBotField(botId, "devices." + device.getDeviceId(), device.getDeviceName());
            } else {
                botRepository.save(bot);
            }
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    public ResponseEntity<?> getDevices(Authentication authentication, String botId) {
        return botForServiceOrAccess(authentication, botId)
                .map(bot -> ResponseEntity.ok(bot.getDevices()))
                .orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    public ResponseEntity<String> removeDevice(Authentication authentication, String botId, String deviceId) {
        return botForServiceOrAccess(authentication, botId).map(bot -> {
            String removed = bot.removeDevice(deviceId);
            if (removed == null) {
                return ResponseEntity.status(HttpStatus.NOT_FOUND).body("no such device");
            }
            // removeDevice also prunes the id out of every device group, so this
            // is two fields rather than one - still two instead of the whole
            // document, which is what trackedPlayers and wipeState needed.
            if (addressableKey(deviceId)) {
                // $pull the dead id out of each group's member array instead of
                // rewriting the whole deviceGroups map from a POJO read at the
                // start of this request. The whole-map write was the very bug
                // this conversion set out to kill: a teammate's !newgroup landing
                // in between was silently discarded, and both callers were told
                // "success".
                org.springframework.data.mongodb.core.query.Update update =
                        new org.springframework.data.mongodb.core.query.Update().unset("devices." + deviceId);
                if (bot.getDeviceGroups() != null) {
                    for (String group : bot.getDeviceGroups().keySet()) {
                        if (addressableKey(group)) update.pull("deviceGroups." + group + ".devices", deviceId);
                    }
                }
                applyToBot(botId, update);
            } else {
                botRepository.save(bot);
            }
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    // Wipe cleanup: the node-bot detected a map wipe and every stored entity id
    // is dead. The per-wipe command authority (!auth grants, !bypassauth) dies
    // with the map in the same update — clearDevices() on the model empties all
    // four; the owner's standing lists live on the user document and survive.
    public ResponseEntity<String> clearDevices(Authentication authentication, String botId) {
        return botForServiceOrAccess(authentication, botId).map(bot -> {
            bot.clearDevices();
            applyToBot(botId, new org.springframework.data.mongodb.core.query.Update()
                    .set("devices", bot.getDevices())
                    .set("deviceGroups", bot.getDeviceGroups())
                    .set("wipeAuthSteamIds", bot.getWipeAuthSteamIds())
                    .set("authBypassed", false));
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    // --- Command authority + friend-share pushes from the node-bot ---

    /**
     * A standing-list delta from an in-game grant command (!trust / !untrust /
     * !admin / !unadmin). Applied to the BOT OWNER's user document —
     * officer implies trusted, untrust drops both — then the resulting state
     * is re-pushed to every running bot that owner has, which also re-syncs
     * the bot the command was typed on (idempotent there). Service account
     * (the node) or the owner themselves; a merely-shared user must not be
     * able to trust themselves.
     */
    public ResponseEntity<String> applyStanding(Authentication authentication, String botId,
                                                String op, String steamId, String name) {
        UsrDetails usrDetails = (UsrDetails) authentication.getPrincipal();
        return botRepository.findById(botId)
                .filter(bot -> isServiceAccount(usrDetails) || bot.isBotOwner(usrDetails.usrId()))
                .map(bot -> {
                    if (!applyStandingOp(bot.getOwnerId(), op, steamId, name)) {
                        return ResponseEntity.badRequest().body("unknown op");
                    }
                    pushAuthStateForOwner(bot.getOwnerId());
                    return ResponseEntity.ok("success");
                }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    /**
     * The four standing ops on one user's lists, field-scoped. `name` is the
     * granted player's current in-game name, remembered for display only.
     * Public-ish (package) because FriendService applies the same ops on
     * friend accept and panel edits.
     */
    boolean applyStandingOp(String ownerUserId, String op, String steamId, String name) {
        if (steamId == null || steamId.isBlank()) return false;
        org.springframework.data.mongodb.core.query.Update update =
                new org.springframework.data.mongodb.core.query.Update();
        switch (op == null ? "" : op) {
            case "trust" -> update.addToSet("trustedSteamIds", steamId);
            case "untrust" -> update.pull("trustedSteamIds", steamId).pull("officerSteamIds", steamId);
            case "officer" -> update.addToSet("officerSteamIds", steamId).addToSet("trustedSteamIds", steamId);
            case "unofficer" -> update.pull("officerSteamIds", steamId);
            default -> {
                return false;
            }
        }
        if (addressableKey(steamId)) {
            if (("trust".equals(op) || "officer".equals(op)) && name != null && !name.isBlank()) {
                update.set("standingNames." + steamId, name);
            } else if ("untrust".equals(op)) {
                update.unset("standingNames." + steamId);
            }
        }
        applyToUser(ownerUserId, update);
        if ("trust".equals(op) || "officer".equals(op)) {
            stickifyDashboardShare(ownerUserId, steamId);
        } else if ("untrust".equals(op)) {
            dropDashboardShareIfUnqualified(ownerUserId, steamId);
        }
        pushBotListForSteamId(steamId);
        return true;
    }

    /**
     * A qualifier currently on one of this owner's bots gets that bot's
     * dashboard share recorded now, so a later kick or new team does not
     * take it away. No-op when they are not on any stored roster yet.
     */
    public void stickifyDashboardShare(String ownerUserId, String steamId) {
        if (steamId == null || steamId.isBlank()) return;
        boolean changed = false;
        for (RustPlusBot bot : botRepository.findByOwnerId(ownerUserId)) {
            if (bot.getTeamSteamIds() != null && bot.getTeamSteamIds().contains(steamId)) {
                applyToBot(bot.getId(), new org.springframework.data.mongodb.core.query.Update()
                        .addToSet("dashboardShareSteamIds", steamId));
                changed = true;
            }
        }
        if (changed) pushBotListForSteamId(steamId);
    }

    /**
     * Owner removed the last remaining grant (not a friend, not on standing).
     * Pull the sticky share from every bot they own; leaving the team never
     * does this.
     */
    public void dropDashboardShareIfUnqualified(String ownerUserId, String steamId) {
        if (steamId == null || steamId.isBlank()) return;
        User owner = userRepository.findById(ownerUserId).orElse(null);
        if (owner == null) return;
        if (accessPolicy.qualifiesForDashboardShare(owner, steamId, friendSteamIdsOf(ownerUserId))) {
            return;
        }
        boolean changed = false;
        for (RustPlusBot bot : botRepository.findByOwnerId(ownerUserId)) {
            if (bot.getDashboardShareSteamIds() != null && bot.getDashboardShareSteamIds().contains(steamId)) {
                applyToBot(bot.getId(), new org.springframework.data.mongodb.core.query.Update()
                        .pull("dashboardShareSteamIds", steamId));
                changed = true;
            }
        }
        if (changed) pushBotListForSteamId(steamId);
    }

    private Set<String> friendSteamIdsOf(String ownerUserId) {
        Set<String> friendUserIds = accessPolicy.friendIdsOf(ownerUserId);
        if (friendUserIds == null || friendUserIds.isEmpty()) return Set.of();
        Set<String> steamIds = new java.util.HashSet<>();
        userRepository.findAllById(friendUserIds).forEach(u -> {
            if (u.getSteamId() != null && !u.getSteamId().isBlank()) steamIds.add(u.getSteamId());
        });
        return steamIds;
    }

    private void pushBotListForSteamId(String steamId) {
        userRepository.findBySteamId(steamId).ifPresent(u -> pushBotListTo(u.getUsername()));
    }

    // This bot's per-wipe !auth list — full-set replace pushed by the node on
    // every !auth/!unauth; the web grant path is dashboardWipeAuth below.
    public ResponseEntity<String> setWipeAuth(Authentication authentication, String botId, List<String> steamIds) {
        if (!isServiceAccount((UsrDetails) authentication.getPrincipal())) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
        }
        return botRepository.findById(botId).map(bot -> {
            List<String> next = steamIds == null ? new ArrayList<>() : steamIds;
            Set<String> changed = new java.util.HashSet<>(
                    bot.getWipeAuthSteamIds() == null ? List.of() : bot.getWipeAuthSteamIds());
            Set<String> incoming = new java.util.HashSet<>(next);
            Set<String> added = new java.util.HashSet<>(incoming);
            added.removeAll(changed);
            changed.removeAll(incoming);
            changed.addAll(added);
            setBotField(botId, "wipeAuthSteamIds", next);
            if (!changed.isEmpty()) {
                userRepository.findBySteamIdIn(changed).forEach(u -> pushBotListTo(u.getUsername()));
            }
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    public ResponseEntity<String> setAuthBypassed(Authentication authentication, String botId, boolean enabled) {
        if (!isServiceAccount((UsrDetails) authentication.getPrincipal())) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
        }
        return botRepository.findById(botId).map(bot -> {
            setBotField(botId, "authBypassed", enabled);
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    /**
     * The node's team-roster push ([{steamId, name, online}]), written on
     * change only. Three things hang off it: {@code teamSteamIds} is the live
     * (or frozen-while-stopped) roster; friends / trusted / officers in the
     * old or new set are added to {@code dashboardShareSteamIds} so a kick
     * or a new team does not take the dashboard away; the online set feeds
     * ephemeral friend presence; and a MEMBERSHIP change refreshes the bot
     * lists of everyone who joined or left plus makes the dashboard stream
     * re-check this bot's viewers immediately (wipe-auth viewers drop; sticky
     * shares stay).
     */
    public ResponseEntity<String> setTeamRoster(Authentication authentication, String botId,
                                                List<Map<String, Object>> members) {
        if (!isServiceAccount((UsrDetails) authentication.getPrincipal())) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
        }
        return botRepository.findById(botId).map(bot -> {
            List<Map<String, Object>> rows = members == null ? List.of() : members;
            List<String> newIds = rows.stream()
                    .map(m -> String.valueOf(m.get("steamId")))
                    .filter(id -> !"null".equals(id) && !id.isBlank())
                    .toList();
            List<String> online = rows.stream()
                    .filter(m -> Boolean.TRUE.equals(m.get("online")))
                    .map(m -> String.valueOf(m.get("steamId")))
                    .toList();
            Set<String> oldIds = new java.util.HashSet<>(
                    bot.getTeamSteamIds() == null ? List.of() : bot.getTeamSteamIds());
            User owner = userRepository.findById(bot.getOwnerId()).orElse(null);
            Set<String> friendSteamIds = friendSteamIdsOf(bot.getOwnerId());
            Set<String> seen = new java.util.HashSet<>(oldIds);
            seen.addAll(newIds);
            for (String id : seen) {
                if (accessPolicy.qualifiesForDashboardShare(owner, id, friendSteamIds)) {
                    applyToBot(botId, new org.springframework.data.mongodb.core.query.Update()
                            .addToSet("dashboardShareSteamIds", id));
                }
            }
            setBotField(botId, "teamSteamIds", newIds);
            presenceService.applyRoster(botId, bot.getOwnerId(), bot.getName(), online,
                    System.currentTimeMillis());

            Set<String> changed = new java.util.HashSet<>(newIds);
            changed.removeAll(oldIds);
            Set<String> removed = new java.util.HashSet<>(oldIds);
            newIds.forEach(removed::remove);
            changed.addAll(removed);
            if (!changed.isEmpty()) {
                userRepository.findBySteamIdIn(changed)
                        .forEach(u -> pushBotListTo(u.getUsername()));
                eventPublisher.publishEvent(new BotRosterChangedEvent(this, botId));
            }
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    /**
     * Wipe-auth from the live dashboard's team panel: an owner or officer
     * grants/revokes a teammate's per-wipe Member role. canPower is exactly
     * the owner-or-officer set, so it doubles as this gate. Pushed live onto
     * the running bot so the chat gate follows within one poll.
     */
    public ResponseEntity<String> dashboardWipeAuth(Authentication auth, String botId, String steamId, boolean grant) {
        if (steamId == null || steamId.isBlank()) return ResponseEntity.badRequest().build();
        return botForCanPower(auth, botId).map(bot -> {
            applyToBot(botId, grant
                    ? new org.springframework.data.mongodb.core.query.Update().addToSet("wipeAuthSteamIds", steamId)
                    : new org.springframework.data.mongodb.core.query.Update().pull("wipeAuthSteamIds", steamId));
            List<String> current = new ArrayList<>(
                    bot.getWipeAuthSteamIds() == null ? List.of() : bot.getWipeAuthSteamIds());
            if (grant) {
                if (!current.contains(steamId)) current.add(steamId);
            } else {
                current.remove(steamId);
            }
            try {
                restTemplate.postForObject(botConfig.REST_URL() + "/bots/authState",
                        Map.of("botId", botId, "wipeAuthSteamIds", current), String.class);
            } catch (Exception e) {
                log.warn("wipe-auth push to bot {} failed: {}", botId, e.getMessage());
            }
            pushBotListForSteamId(steamId);
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    public ResponseEntity<?> getWipeState(Authentication authentication, String botId) {
        return botForServiceOrAccess(authentication, botId)
                .map(bot -> ResponseEntity.ok(
                        bot.getWipeState() == null ? new HashMap<String, String>() : bot.getWipeState()))
                .orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    // Full-set replace of the wipe fingerprint (wipeTime/seed/mapSize) — the node-bot
    // owns the values and pushes them after every baseline/wipe.
    public ResponseEntity<String> setWipeState(Authentication authentication, String botId, HashMap<String, String> wipeState) {
        return botForServiceOrAccess(authentication, botId).map(bot -> {
            setBotField(botId, "wipeState", wipeState == null ? new HashMap<>() : wipeState);
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    public ResponseEntity<?> getDeviceGroups(Authentication authentication, String botId) {
        return botForServiceOrAccess(authentication, botId)
                .map(bot -> ResponseEntity.ok(
                        bot.getDeviceGroups() == null ? new HashMap<String, DeviceGroup>() : bot.getDeviceGroups()))
                .orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    // Full-set replace (like trackedPlayers/wipeState): the node-bot owns the
    // group logic and pushes the whole map on every change.
    public ResponseEntity<String> setDeviceGroups(Authentication authentication, String botId, HashMap<String, DeviceGroup> deviceGroups) {
        return botForServiceOrAccess(authentication, botId).map(bot -> {
            setBotField(botId, "deviceGroups", deviceGroups == null ? new HashMap<>() : deviceGroups);
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    public ResponseEntity<?> getTrackedPlayers(Authentication authentication, String botId) {
        return botForServiceOrAccess(authentication, botId)
                .map(bot -> ResponseEntity.ok(
                        bot.getTrackedPlayers() == null ? new HashMap<String, String>() : bot.getTrackedPlayers()))
                .orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    // The node-bot pushes the !teamtimes toggle here on every in-chat flip, so
    // the setting survives its restarts (it rides back on the /bots/start payload).
    public ResponseEntity<String> setTeamTimes(Authentication authentication, String botId, boolean enabled) {
        return botForServiceOrAccess(authentication, botId).map(bot -> {
            setBotField(botId, "teamTimesEnabled", enabled);
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    // Hibernation clock (epoch ms of the last teammate seen online) — pushed by
    // the node-bot, throttled there; rides back on the /bots/start payload so a
    // node-bot redeploy resumes the 24h countdown instead of restarting it.
    public ResponseEntity<String> setLastTeamOnline(Authentication authentication, String botId, long at) {
        return botForServiceOrAccess(authentication, botId).map(bot -> {
            setBotField(botId, "lastTeamOnlineAt", at);
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    // Per-member last-online stamps (steamId -> epoch ms) for the web team
    // panel — full-set replace pushed by the node-bot (throttled there); rides
    // back on the /bots/start payload so the stamps survive its redeploys.
    public ResponseEntity<String> setTeamLastOnline(Authentication authentication, String botId, HashMap<String, Long> teamLastOnline) {
        return botForServiceOrAccess(authentication, botId).map(bot -> {
            setBotField(botId, "teamLastOnline", teamLastOnline == null ? new HashMap<>() : teamLastOnline);
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    // Full-set replace of this bot's tracked players (BM playerId -> name); the node-bot
    // tracker owns the list and pushes the whole map on every change.
    public ResponseEntity<String> setTrackedPlayers(Authentication authentication, String botId, HashMap<String, String> trackedPlayers) {
        return botForServiceOrAccess(authentication, botId).map(bot -> {
            setBotField(botId, "trackedPlayers", trackedPlayers == null ? new HashMap<>() : trackedPlayers);
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    public ResponseEntity<?> getTrackedGroups(Authentication authentication, String botId) {
        return botForServiceOrAccess(authentication, botId)
                .map(bot -> ResponseEntity.ok(
                        bot.getTrackedGroups() == null ? new HashMap<String, TrackedGroup>() : bot.getTrackedGroups()))
                .orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    // Full-set replace (like deviceGroups/trackedPlayers): the node-bot owns
    // the map-group logic and pushes the whole map on every change.
    public ResponseEntity<String> setTrackedGroups(Authentication authentication, String botId, HashMap<String, TrackedGroup> trackedGroups) {
        return botForServiceOrAccess(authentication, botId).map(bot -> {
            setBotField(botId, "trackedGroups", trackedGroups == null ? new HashMap<>() : trackedGroups);
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    // Live-dashboard map data, proxied from the node-bot's in-memory getMap
    // response. User-facing (view access via botForCanView) — the
    // per-tick snapshot deliberately has NO REST endpoint, it only travels over
    // the /ws channel (DashboardStreamService).
    public ResponseEntity<String> dashboardMapMeta(Authentication auth, String botId) {
        return botForCanView(auth, botId).map(bot -> {
            try {
                String body = restTemplate.getForObject(
                        botConfig.REST_URL() + "/bots/mapMeta?botId=" + botId, String.class);
                return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON).body(body);
            } catch (Exception e) {
                return ResponseEntity.status(HttpStatus.BAD_GATEWAY)
                        .contentType(MediaType.APPLICATION_JSON)
                        .body("{\"error\":\"node-bot unreachable\"}");
            }
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    // The ~1MB map JPEG. If-None-Match is forwarded so the node's ETag (the
    // wipe fingerprint) can answer 304 end-to-end — a page refresh re-ships
    // nothing until the map actually changes.
    public ResponseEntity<byte[]> dashboardMapImage(Authentication auth, String botId, String ifNoneMatch) {
        return botForCanView(auth, botId).map(bot -> {
            try {
                HttpHeaders headers = new HttpHeaders();
                if (ifNoneMatch != null) headers.set(HttpHeaders.IF_NONE_MATCH, ifNoneMatch);
                ResponseEntity<byte[]> upstream = restTemplate.exchange(
                        botConfig.REST_URL() + "/bots/mapImage?botId=" + botId,
                        HttpMethod.GET, new HttpEntity<>(headers), byte[].class);
                HttpHeaders out = new HttpHeaders();
                copyHeader(upstream.getHeaders(), out, HttpHeaders.CONTENT_TYPE);
                copyHeader(upstream.getHeaders(), out, HttpHeaders.ETAG);
                copyHeader(upstream.getHeaders(), out, HttpHeaders.CACHE_CONTROL);
                return ResponseEntity.status(upstream.getStatusCode()).headers(out).body(upstream.getBody());
            } catch (HttpClientErrorException e) {
                // 404 = map not fetched yet (bot just started / just wiped). The node
                // says WHY in the body ({error, reason}) — pass it through instead of
                // dropping it, or the dashboard can only ever report "not available".
                return passThroughError(e, "mapImage", botId);
            } catch (Exception e) {
                log.warn("mapImage proxy to node-bot failed for bot {}: {}", botId, e.toString());
                return ResponseEntity.status(HttpStatus.BAD_GATEWAY).<byte[]>build();
            }
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    // Keep the node's diagnostic body (and its content type) on an error hop.
    // Both image proxies used to answer `.build()` — no body at all — so every
    // failure reached the browser as a bare status code and the reason the node
    // had already worked out was discarded in transit.
    private ResponseEntity<byte[]> passThroughError(HttpClientErrorException e, String what, String botId) {
        byte[] body = e.getResponseBodyAsByteArray();
        String detail = body.length > 0
                ? new String(body, java.nio.charset.StandardCharsets.UTF_8)
                : "(no body)";
        // Throttled for the same reason node-bot throttles its side: the caller is
        // a 5s retry loop in the browser, so an unchanging failure wrote a WARN
        // every 5 seconds per open tab. Keyed by the full message, so a CHANGE of
        // reason still reports at once — that transition is the informative part.
        if (shouldLogProxyFailure(what + "|" + botId + "|" + detail)) {
            // A 404 here is an INTENDED outcome, not a fault: the node answered
            // "this resource is deliberately unavailable right now" (map not
            // fetched yet, rustmaps link unresolvable for this world) and the
            // {error, reason} body already reaches the browser. The dashboard
            // re-asks about once a minute per open tab — the same period as the
            // throttle above — so an expected 404 wrote a WARN per minute per
            // viewer for as long as the tab stayed open. Genuine anomalies
            // (401/403/5xx out of the node) stay at warn.
            if (e.getStatusCode().value() == 404) {
                log.debug("{} unavailable for bot {}: {} {}", what, botId, e.getStatusCode(), detail);
            } else {
                log.warn("{} unavailable for bot {}: {} {}", what, botId, e.getStatusCode(), detail);
            }
        }
        HttpHeaders out = new HttpHeaders();
        out.setContentType(MediaType.APPLICATION_JSON);
        out.set(HttpHeaders.CACHE_CONTROL, "no-store");
        return ResponseEntity.status(e.getStatusCode()).headers(out).body(body);
    }

    private static final long PROXY_LOG_REPEAT_MS = 60_000;
    private final Map<String, Long> lastProxyFailureLog = new ConcurrentHashMap<>();

    /** True at most once a minute per distinct message. Bounded: bot ids churn. */
    private boolean shouldLogProxyFailure(String key) {
        long now = System.currentTimeMillis();
        Long previous = lastProxyFailureLog.get(key);
        if (previous != null && now - previous < PROXY_LOG_REPEAT_MS) return false;
        lastProxyFailureLog.put(key, now);
        if (lastProxyFailureLog.size() > 500) {
            lastProxyFailureLog.entrySet()
                    .removeIf(entry -> now - entry.getValue() >= PROXY_LOG_REPEAT_MS);
        }
        return true;
    }

    /**
     * The rustmaps.com page for this server's current map, for the button under
     * the live map.
     *
     * Byte-for-byte proxied like the map JPEG: the node caches the map id per
     * wipe and ETags on the wipe fingerprint, so a page refresh is a 304 and a
     * wipe busts it. 404 is a NORMAL answer here,
     * not a fault: BattleMetrics may not list the server at all, or its listing
     * may describe a different Rust world on the same IP, and either way the
     * dashboard just renders no button.
     */
    public ResponseEntity<byte[]> dashboardRustmapsUrl(Authentication auth, String botId, String ifNoneMatch) {
        return botForCanView(auth, botId).map(bot -> {
            try {
                HttpHeaders headers = new HttpHeaders();
                if (ifNoneMatch != null) headers.set(HttpHeaders.IF_NONE_MATCH, ifNoneMatch);
                ResponseEntity<byte[]> upstream = restTemplate.exchange(
                        botConfig.REST_URL() + "/bots/rustmapsUrl?botId=" + botId,
                        HttpMethod.GET, new HttpEntity<>(headers), byte[].class);
                HttpHeaders out = new HttpHeaders();
                copyHeader(upstream.getHeaders(), out, HttpHeaders.CONTENT_TYPE);
                copyHeader(upstream.getHeaders(), out, HttpHeaders.ETAG);
                copyHeader(upstream.getHeaders(), out, HttpHeaders.CACHE_CONTROL);
                return ResponseEntity.status(upstream.getStatusCode()).headers(out).body(upstream.getBody());
            } catch (HttpClientErrorException e) {
                return passThroughError(e, "rustmapsUrl", botId);
            } catch (Exception e) {
                log.warn("rustmapsUrl proxy to node-bot failed for bot {}: {}", botId, e.toString());
                return ResponseEntity.status(HttpStatus.BAD_GATEWAY).<byte[]>build();
            }
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    private static void copyHeader(HttpHeaders from, HttpHeaders to, String name) {
        String value = from.getFirst(name);
        if (value != null) to.set(name, value);
    }

    // Map-group actions (live dashboard), all proxied to the node-bot which
    // owns the group logic and every BattleMetrics lookup (via bm-gateway —
    // this backend never talks to BM). The node's JSON answer passes through.
    private ResponseEntity<String> proxyGroupAction(Authentication auth, String botId, String path, Map<String, Object> payload) {
        // Track-group edits mutate shared team state — input rights required.
        return botForCanInput(auth, botId).map(bot -> {
            try {
                Map<String, Object> body = new HashMap<>(payload);
                body.put("botId", botId);
                String answer = restTemplate.postForObject(
                        botConfig.REST_URL() + path, body, String.class);
                return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON).body(answer);
            } catch (HttpClientErrorException e) {
                return ResponseEntity.status(e.getStatusCode())
                        .contentType(MediaType.APPLICATION_JSON)
                        .body(e.getResponseBodyAsString());
            } catch (Exception e) {
                return ResponseEntity.status(HttpStatus.BAD_GATEWAY)
                        .contentType(MediaType.APPLICATION_JSON)
                        .body("{\"error\":\"node-bot unreachable\"}");
            }
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    public ResponseEntity<String> dashboardAddGroup(Authentication auth, String botId, double x, double y) {
        return proxyGroupAction(auth, botId, "/bots/addGroup", Map.of("x", x, "y", y));
    }

    public ResponseEntity<String> dashboardDeleteGroup(Authentication auth, String botId, String name) {
        return proxyGroupAction(auth, botId, "/bots/deleteGroup", Map.of("name", name));
    }

    public ResponseEntity<String> dashboardAddGroupMember(Authentication auth, String botId, String name, String query) {
        return proxyGroupAction(auth, botId, "/bots/addGroupMember", Map.of("name", name, "query", query));
    }

    public ResponseEntity<String> dashboardRemoveGroupMember(Authentication auth, String botId, String name, String bmId) {
        return proxyGroupAction(auth, botId, "/bots/removeGroupMember", Map.of("name", name, "bmId", bmId));
    }

    // Flat !track list remove (tracked panel X) — same proxy contract as the
    // group actions; the node-bot owns the tracker state and its persistence.
    public ResponseEntity<String> dashboardUntrackPlayer(Authentication auth, String botId, String bmId) {
        return proxyGroupAction(auth, botId, "/bots/untrackPlayer", Map.of("bmId", bmId));
    }

    // Web dashboard smart-switch toggle: silent setEntityValue on the node
    // side (no team-chat line, unlike the in-game !toggle).
    public ResponseEntity<String> dashboardToggle(Authentication auth, String botId, String entityId, boolean value) {
        return botForCanInput(auth, botId).map(bot -> {
            try {
                String body = restTemplate.postForObject(
                        botConfig.REST_URL() + "/bots/toggleDevice",
                        Map.of("botId", botId, "entityId", entityId, "value", value),
                        String.class);
                return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON).body(body);
            } catch (Exception e) {
                return ResponseEntity.status(HttpStatus.BAD_GATEWAY)
                        .contentType(MediaType.APPLICATION_JSON)
                        .body("{\"error\":\"node-bot unreachable\"}");
            }
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    // Same, for a device group (!newgroup/!gadd): node sets every member to the
    // group's new state in one pass, so this stays a thin passthrough.
    public ResponseEntity<String> dashboardToggleGroup(Authentication auth, String botId, String groupName, boolean value) {
        return botForCanInput(auth, botId).map(bot -> {
            try {
                String body = restTemplate.postForObject(
                        botConfig.REST_URL() + "/bots/toggleGroup",
                        Map.of("botId", botId, "groupName", groupName, "value", value),
                        String.class);
                return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON).body(body);
            } catch (Exception e) {
                return ResponseEntity.status(HttpStatus.BAD_GATEWAY)
                        .contentType(MediaType.APPLICATION_JSON)
                        .body("{\"error\":\"node-bot unreachable\"}");
            }
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    // Web dashboard chat input → node-bot: "!commands" dispatch like Discord
    // input, plain text relays into team chat as "<user>: <text>". The sender
    // is ALWAYS the authenticated username — never client-supplied.
    public ResponseEntity<String> dashboardSay(Authentication auth, String botId, String message) {
        if (message == null || message.isBlank()) {
            return ResponseEntity.badRequest().build();
        }
        UsrDetails usrDetails = (UsrDetails) auth.getPrincipal();
        return botForCanInput(auth, botId).map(bot -> {
            try {
                String body = restTemplate.postForObject(
                        botConfig.REST_URL() + "/bots/webChat",
                        Map.of("botId", botId, "sender", usrDetails.getUsername(), "message", message),
                        String.class);
                return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON).body(body);
            } catch (Exception e) {
                return ResponseEntity.status(HttpStatus.BAD_GATEWAY)
                        .contentType(MediaType.APPLICATION_JSON)
                        .body("{\"error\":\"node-bot unreachable\"}");
            }
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    //Update All
    private void webSocketUpdate() {
        // Every caller of this is a real state change (bot created, renamed,
        // started, stopped), so it must not be served a cached running list.
        invalidateRunningCache();
        final List<String> runningBots = getRunning();
        rustPlusEventHandler.getAllConnectedUsers().forEach(user ->
                userRepository.findByUsername(user).ifPresent(userObj ->
                        rustPlusEventHandler.sendStatusUpdateToUser(user, buildBotDataForUser(userObj, runningBots))));
    }

    /**
     * A socket connecting, or asking for a refresh, is a read — it changes
     * nothing for anyone else. This used to call {@link #webSocketUpdate()},
     * so one client-controlled frame rebuilt and pushed the bot list for EVERY
     * connected account; 50 sockets looping it was enough to saturate the
     * backend and node-bot together. Now it answers only the asker.
     */
    /**
     * Rebuild and push one account's bot list. Used wherever something changed
     * for a SPECIFIC user rather than for everyone, so the change reaches them
     * without a fleet-wide broadcast. Public: FriendService pushes on friend
     * accept/unfriend (the friend-share changes what each side sees).
     */
    public void pushBotListTo(String username) {
        if (username == null) return;
        final List<String> runningBots = getRunning();
        userRepository.findByUsername(username).ifPresent(user ->
                rustPlusEventHandler.sendStatusUpdateToUser(username, buildBotDataForUser(user, runningBots)));
    }

    @EventListener
    public void handleClientConnected(ClientConnectedEvent event) {
        String username = event.getUsername();
        if (username == null) return;
        final List<String> runningBots = getRunning();
        userRepository.findByUsername(username).ifPresent(user ->
                rustPlusEventHandler.sendStatusUpdateToUser(username, buildBotDataForUser(user, runningBots)));
    }

    // Cheap collapse of a burst: this is a blocking cross-container GET, and
    // the connect/refresh path can be driven by clients. State changes call
    // invalidateRunningCache() first, so the only thing this window can make
    // stale is a start/stop initiated by someone else in the last second.
    static final long RUNNING_CACHE_MS = 1_000;
    private volatile List<String> runningCache = null;
    private volatile long runningCacheAt = 0L;

    private void invalidateRunningCache() {
        runningCache = null;
    }

    private List<String> getRunning() {
        final List<String> cached = runningCache;
        if (cached != null && System.currentTimeMillis() - runningCacheAt < RUNNING_CACHE_MS) {
            return cached;
        }
        final List<String> runningBots = new ArrayList<>();
        try {
            List<String> runRes = restTemplate.exchange(
                    botConfig.REST_URL() + "/bots/running",
                    HttpMethod.GET,
                    null,
                    new ParameterizedTypeReference<List<String>>() {}
            ).getBody();
            assert runRes != null;
            runningBots.addAll(runRes);
        } catch (Exception e) {
            log.warn("fetching running bots from the node failed: {}", e.getMessage());
            // A failed fetch is NOT cached: caching "nothing is running" would
            // render every bot stopped for a second after one blip, and would
            // hide a recovery for exactly as long.
            return runningBots;
        }
        List<String> snapshot = List.copyOf(runningBots);
        runningCacheAt = System.currentTimeMillis();
        runningCache = snapshot;
        return snapshot;
    }

    public ResponseEntity<?> updateServerName(Authentication authentication, String botId, String serverName) {
        return botForServiceOrAccess(authentication, botId).map(bot -> {
            // The name is the bot doc's display identity everywhere (Bots list,
            // Discord bind key). A bot that hasn't finished its first getInfo has
            // none — never let a blank or a stringified JS undefined overwrite
            // the last known name.
            if (serverName == null || serverName.isBlank() || "undefined".equals(serverName)) {
                return ResponseEntity.ok("ignored");
            }
            setBotField(botId, "name", serverName);
            webSocketUpdate();
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    // FCM routing (alarm/pairing -> which bot): resolves ARBITRARY users' bots, so
    // only the node-bot's service account may call it.
    public ResponseEntity<?> getIdByServerIpAndUserId(Authentication authentication, String serverIp,
                                                      String serverPort, String userId) {
        if (!isServiceAccount((UsrDetails) authentication.getPrincipal())) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
        }
        return userRepository.findById(userId).map(user -> {
            // Match ip AND port when the caller has one: two servers on the same
            // host (common with rented instances) used to route every raid alarm
            // to whichever bot happened to sort first — the wrong team's chat.
            // Port-less callers keep the old ip-only behavior.
            List<String> running = getRunningBots();
            List<RustPlusBot> accessible = accessibleBots(userId).stream()
                    .filter(bot -> bot.getIp().equals(serverIp))
                    .filter(bot -> serverPort == null || serverPort.isBlank()
                            || serverPort.equals(bot.getPort()))
                    .toList();

            // Resolution order, most-capable first:
            //  1. a RUNNING bot the user owns or was shared — since the
            //     one-per-team rule a teammate's own paired-but-stopped
            //     document coexists with the team's running bot, and resolving
            //     to the stopped one would drop the event;
            //  2. a RUNNING bot whose live team the user is in (teamBotFor) —
            //     a teammate's device pairing/alarm belongs to the team's bot
            //     even when the owner never shared dashboard access;
            //  3. a stopped accessible bot — undeliverable, but the node's
            //     "bot isn't running - start it" log names the actual fix.
            String botId = accessible.stream()
                    .filter(bot -> running.contains(bot.getId()))
                    .map(RustPlusBot::getId)
                    .findFirst()
                    .orElseGet(() -> teamBotFor(user, serverIp, serverPort)
                            .orElseGet(() -> accessible.stream()
                                    .map(RustPlusBot::getId)
                                    .findFirst()
                                    .orElse(null)));
            return ResponseEntity.ok(botId);
        }).orElseGet(() -> ResponseEntity.notFound().build());
    }

    /**
     * Bind a Discord channel to a bot — and unbind whatever else held it.
     *
     * <p>The detach used to happen only in node-bot's memory
     * ({@code BotManager.bindChannelToBot} calls {@code setDiscordChannel("")} on
     * the previous bot) while this method persisted just the new binding. So after
     * any {@code !switch}, TWO documents carried the same channel: the stale one
     * came back on the next {@code /bots/start} restore, both bots mirrored team
     * chat into it, and {@code getBotByChannel} returned whichever the map yielded
     * first. One channel, two servers' chat, non-deterministically.
     *
     * <p>Making it exclusive HERE rather than in the node is what lets the channel
     * be resolved from the database at all — which is exactly what the extracted
     * Discord bridge needs, since it has no bot registry of its own.
     */
    public ResponseEntity<String> addDiscordChannel(Authentication authentication, String botId, String discordChannelId) {
        // SERVICE ACCOUNT ONLY. Binding decides where a team's raid alerts go and
        // whose in-game chat a Discord channel is typed into, and this method
        // actively DETACHES the channel from whoever held it — so as an
        // authenticated-user endpoint it was a one-request cross-tenant steal:
        // name any channel id, and its owner's binding is nulled in Mongo while
        // yours takes over. Nothing here can verify the caller controls the
        // channel; only node-bot's !bind can, because it has proof the command
        // was typed in that channel by someone holding Manage Channels there
        // (DiscordBotCommands.canBindHere). The web UI has never called this.
        if (!isServiceAccount((UsrDetails) authentication.getPrincipal())) {
            return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
        }
        return botForServiceOrAccess(authentication, botId).map(bot -> {
            if (discordChannelId != null && !discordChannelId.isBlank()) {
                // Heals legacy duplicates lazily: any bot still holding this
                // channel loses it the next time somebody binds.
                for (RustPlusBot other : botRepository.findByDiscordChannelId(discordChannelId)) {
                    if (other.getId().equals(botId)) continue;
                    other.setDiscordChannelId(null);
                    setBotField(other.getId(), "discordChannelId", null);
                    log.info("discord channel {} detached from bot {} (bound to {})",
                            discordChannelId, other.getId(), botId);
                }
            }
            bot.setDiscordChannelId(discordChannelId);
            setBotField(botId, "discordChannelId", discordChannelId);
            return ResponseEntity.ok("success");
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }

    // Source of truth for the running set is the persisted `running` flag (#8): the
    // in-memory cache is wiped on a backend restart, so after a restart we restore the
    // set from Mongo (and re-seed the cache) — this is what onOpen uses to re-start bots.
    public List<String> getRunningBots() {
        List<String> cached = cacheService.getRunningBots();
        if (!cached.isEmpty()) return cached;
        List<String> persisted = new ArrayList<>();
        botRepository.findByRunningTrue().forEach(bot -> {
            persisted.add(bot.getId());
            cacheService.addRunningBot(bot.getId());
        });
        return persisted;
    }
}
