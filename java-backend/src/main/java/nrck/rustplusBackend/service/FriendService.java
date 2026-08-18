package nrck.rustplusBackend.service;

import nrck.rustplusBackend.RustPlusEventHandler;
import nrck.rustplusBackend.model.FriendRequest;
import nrck.rustplusBackend.model.Friendship;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.model.UserNotification;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.FriendRequestRepository;
import nrck.rustplusBackend.repo.FriendshipRepository;
import nrck.rustplusBackend.repo.UserNotificationRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.data.domain.PageRequest;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

/**
 * Friends, requests, notifications and the standing-list panel (friends &
 * roles). Friendship is account-level and Steam-linked-only: accepting adds
 * each side's steamId to the OTHER side's trusted standing list. Dashboard
 * share for a bot is sticky once a friend / trusted / admin has been on that
 * bot's team (BotAccessPolicy / dashboardShareSteamIds). This service tells
 * both sides their lists changed, and asks RustPlusService to drop the sticky
 * share when the last remaining grant is gone.
 *
 * <p>Unfriending deliberately does NOT drop standing: the per-row setting
 * (PUT /trust/{steamId}) is the way to revoke command rights. The dashboard
 * share stays while they are still a friend OR still on standing.
 */
@Service
public class FriendService {

    private static final Logger log = LoggerFactory.getLogger(FriendService.class);
    private static final int NOTIFICATION_PAGE = 30;

    private final UserRepository userRepository;
    private final FriendRequestRepository requestRepository;
    private final FriendshipRepository friendshipRepository;
    private final UserNotificationRepository notificationRepository;
    private final BotRepository botRepository;
    private final RustPlusService rustPlusService;
    private final RustPlusEventHandler eventHandler;
    private final PresenceService presenceService;
    private final org.springframework.data.mongodb.core.MongoTemplate mongoTemplate;

    public FriendService(UserRepository userRepository, FriendRequestRepository requestRepository,
                         FriendshipRepository friendshipRepository, UserNotificationRepository notificationRepository,
                         BotRepository botRepository, RustPlusService rustPlusService,
                         RustPlusEventHandler eventHandler, PresenceService presenceService,
                         org.springframework.data.mongodb.core.MongoTemplate mongoTemplate) {
        this.userRepository = userRepository;
        this.requestRepository = requestRepository;
        this.friendshipRepository = friendshipRepository;
        this.notificationRepository = notificationRepository;
        this.botRepository = botRepository;
        this.rustPlusService = rustPlusService;
        this.eventHandler = eventHandler;
        this.presenceService = presenceService;
        this.mongoTemplate = mongoTemplate;
    }

    // --- requests ---

    public ResponseEntity<String> sendRequest(String fromUserId, String toUsername) {
        User from = userRepository.findById(fromUserId).orElse(null);
        if (from == null) return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
        Optional<User> target = userRepository.findByUsername(toUsername == null ? "" : toUsername.trim());
        if (target.isEmpty()) return ResponseEntity.status(HttpStatus.NOT_FOUND).body("No user by that name.");
        User to = target.get();
        if (to.getId().equals(from.getId())) {
            return ResponseEntity.badRequest().body("That is you.");
        }
        // Steam-linked accounts only: the whole point of a friendship is the
        // steamId-keyed trust + team share, neither of which exists without one.
        if (from.getSteamId() == null || from.getSteamId().isBlank()) {
            return ResponseEntity.badRequest().body("Link your Steam account first (friends work by Steam identity).");
        }
        if (to.getSteamId() == null || to.getSteamId().isBlank()) {
            return ResponseEntity.badRequest().body("That account has no Steam login linked yet.");
        }
        if (friendshipRepository.existsByUserAAndUserB(
                Friendship.lo(from.getId(), to.getId()), Friendship.hi(from.getId(), to.getId()))) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body("You are already friends.");
        }
        // Their request meeting its mirror is an accept, not a duplicate.
        if (requestRepository.findByFromUserIdAndToUserId(to.getId(), from.getId()).isPresent()) {
            return accept(from.getId(), to.getUsername());
        }
        if (requestRepository.findByFromUserIdAndToUserId(from.getId(), to.getId()).isPresent()) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body("Request already sent.");
        }
        try {
            requestRepository.save(new FriendRequest(from.getId(), to.getId(), System.currentTimeMillis()));
        } catch (DuplicateKeyException e) {
            return ResponseEntity.status(HttpStatus.CONFLICT).body("Request already sent.");
        }
        notify(to, "friend_request", Map.of("from", from.getUsername()));
        log.info("friend request {} -> {}", from.getUsername(), to.getUsername());
        return ResponseEntity.ok("request sent");
    }

    public ResponseEntity<String> accept(String userId, String fromUsername) {
        User me = userRepository.findById(userId).orElse(null);
        if (me == null) return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
        Optional<User> other = userRepository.findByUsername(fromUsername == null ? "" : fromUsername.trim());
        if (other.isEmpty()) return ResponseEntity.status(HttpStatus.NOT_FOUND).body("No user by that name.");
        User from = other.get();
        Optional<FriendRequest> request = requestRepository.findByFromUserIdAndToUserId(from.getId(), me.getId());
        if (request.isEmpty()) return ResponseEntity.status(HttpStatus.NOT_FOUND).body("No pending request from them.");
        requestRepository.delete(request.get());
        // Both directions may hold a pending row (they crossed) — clear ours too.
        requestRepository.findByFromUserIdAndToUserId(me.getId(), from.getId())
                .ifPresent(requestRepository::delete);
        try {
            friendshipRepository.save(new Friendship(me.getId(), from.getId(), System.currentTimeMillis()));
        } catch (DuplicateKeyException e) {
            // Two accepts raced; the friendship exists, which is the goal.
        }
        // Each side lands on the OTHER side's standing list as trusted (if not
        // already there — re-friending restores it, an existing officer keeps
        // their flag because "trust" only ever adds).
        rustPlusService.applyStandingOp(me.getId(), "trust", from.getSteamId(), from.getSteamName());
        rustPlusService.applyStandingOp(from.getId(), "trust", me.getSteamId(), me.getSteamName());
        rustPlusService.pushAuthStateForOwner(me.getId());
        rustPlusService.pushAuthStateForOwner(from.getId());
        // The friend-share may light up bots on both dashboards right away
        // (each other's bots whose stored roster already lists them).
        rustPlusService.stickifyDashboardShare(me.getId(), from.getSteamId());
        rustPlusService.stickifyDashboardShare(from.getId(), me.getSteamId());
        rustPlusService.pushBotListTo(me.getUsername());
        rustPlusService.pushBotListTo(from.getUsername());
        notify(from, "friend_accepted", Map.of("by", me.getUsername()));
        log.info("friendship {} <-> {}", me.getUsername(), from.getUsername());
        return ResponseEntity.ok("accepted");
    }

    public ResponseEntity<String> decline(String userId, String fromUsername) {
        Optional<User> other = userRepository.findByUsername(fromUsername == null ? "" : fromUsername.trim());
        if (other.isEmpty()) return ResponseEntity.status(HttpStatus.NOT_FOUND).body("No user by that name.");
        Optional<FriendRequest> request = requestRepository.findByFromUserIdAndToUserId(other.get().getId(), userId);
        if (request.isEmpty()) return ResponseEntity.status(HttpStatus.NOT_FOUND).body("No pending request from them.");
        requestRepository.delete(request.get());
        return ResponseEntity.ok("declined");
    }

    public ResponseEntity<String> unfriend(String userId, String username) {
        User me = userRepository.findById(userId).orElse(null);
        if (me == null) return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
        Optional<User> other = userRepository.findByUsername(username == null ? "" : username.trim());
        if (other.isEmpty()) return ResponseEntity.status(HttpStatus.NOT_FOUND).body("No user by that name.");
        Optional<Friendship> friendship = friendshipRepository.findByUserAAndUserB(
                Friendship.lo(userId, other.get().getId()), Friendship.hi(userId, other.get().getId()));
        if (friendship.isEmpty()) return ResponseEntity.status(HttpStatus.NOT_FOUND).body("Not friends.");
        friendshipRepository.delete(friendship.get());
        // Standing stays (the panel's per-row setting is how rights are
        // revoked). Sticky dashboard share stays too while they are still
        // trusted or admin; drop it only when that last grant is gone.
        rustPlusService.dropDashboardShareIfUnqualified(me.getId(), other.get().getSteamId());
        rustPlusService.dropDashboardShareIfUnqualified(other.get().getId(), me.getSteamId());
        rustPlusService.pushBotListTo(me.getUsername());
        rustPlusService.pushBotListTo(other.get().getUsername());
        log.info("unfriended {} <-> {}", me.getUsername(), other.get().getUsername());
        return ResponseEntity.ok("unfriended");
    }

    // --- lists ---

    /** The friends panel: one row per friend, presence included where visible. */
    public ResponseEntity<?> listFriends(String userId) {
        User me = userRepository.findById(userId).orElse(null);
        if (me == null) return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
        List<Map<String, Object>> rows = new ArrayList<>();
        for (Friendship f : friendshipRepository.findByUserAOrUserB(userId, userId)) {
            userRepository.findById(f.otherThan(userId)).ifPresent(friend -> {
                Map<String, Object> row = new LinkedHashMap<>();
                row.put("username", friend.getUsername());
                row.put("steamId", friend.getSteamId());
                row.put("avatarUrl", friend.getSteamAvatar());
                row.put("standing", standingOf(me, friend.getSteamId()));
                row.put("presence", visiblePresence(me, friend));
                rows.add(row);
            });
        }
        return ResponseEntity.ok(rows);
    }

    /**
     * Presence a viewer may see for one friend: sightings sourced from a bot
     * the viewer owns or is whitelisted on, or one the friend owns — never
     * from an unrelated tenant's bot. Honest wording is the client's job: this
     * means "on a watched team", not "online in Rust".
     */
    private Map<String, Object> visiblePresence(User viewer, User friend) {
        for (PresenceService.Sighting s : presenceService.sightingsOf(friend.getSteamId())) {
            boolean visible = s.ownerId().equals(viewer.getId())
                    || s.ownerId().equals(friend.getId())
                    || botRepository.findById(s.botId())
                            .map(bot -> bot.getAllowedUsers() != null && bot.getAllowedUsers().contains(viewer.getId()))
                            .orElse(false);
            if (visible) {
                Map<String, Object> presence = new LinkedHashMap<>();
                presence.put("serverName", s.serverName());
                presence.put("onlineSince", s.onlineSince());
                return presence;
            }
        }
        return null;
    }

    private String standingOf(User owner, String steamId) {
        if (steamId == null) return null;
        if (owner.getOfficerSteamIds() != null && owner.getOfficerSteamIds().contains(steamId)) return "officer";
        if (owner.getTrustedSteamIds() != null && owner.getTrustedSteamIds().contains(steamId)) return "trusted";
        return null;
    }

    /**
     * The full standing list, friends and bare !trust'ed steamIds alike — the
     * panel's quieter per-row fold.
     */
    public ResponseEntity<?> listStanding(String userId) {
        User me = userRepository.findById(userId).orElse(null);
        if (me == null) return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
        Set<String> all = new LinkedHashSet<>();
        if (me.getOfficerSteamIds() != null) all.addAll(me.getOfficerSteamIds());
        if (me.getTrustedSteamIds() != null) all.addAll(me.getTrustedSteamIds());
        Map<String, User> bySteamId = new HashMap<>();
        if (!all.isEmpty()) {
            userRepository.findBySteamIdIn(all).forEach(u -> bySteamId.put(u.getSteamId(), u));
        }
        Set<String> friendIds = new java.util.HashSet<>();
        friendshipRepository.findByUserAOrUserB(userId, userId).forEach(f -> friendIds.add(f.otherThan(userId)));
        List<Map<String, Object>> rows = new ArrayList<>();
        for (String steamId : all) {
            User account = bySteamId.get(steamId);
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("steamId", steamId);
            row.put("standing", standingOf(me, steamId));
            row.put("name", me.getStandingNames() != null && me.getStandingNames().get(steamId) != null
                    ? me.getStandingNames().get(steamId)
                    : account != null ? account.getSteamName() : null);
            row.put("username", account != null ? account.getUsername() : null);
            row.put("isFriend", account != null && friendIds.contains(account.getId()));
            rows.add(row);
        }
        return ResponseEntity.ok(rows);
    }

    /**
     * The per-row setting: none / trusted / officer on MY standing list,
     * account-wide. This — not unfriending — is how command rights are taken
     * away from a friend.
     */
    public ResponseEntity<String> setStanding(String userId, String steamId, String standing) {
        if (steamId == null || steamId.isBlank()) return ResponseEntity.badRequest().build();
        boolean ok;
        if (standing == null || standing.isBlank() || "none".equals(standing)) {
            ok = rustPlusService.applyStandingOp(userId, "untrust", steamId, null);
        } else if ("trusted".equals(standing)) {
            // Dropping officer while keeping trust needs both ops.
            ok = rustPlusService.applyStandingOp(userId, "unofficer", steamId, null)
                    && rustPlusService.applyStandingOp(userId, "trust", steamId, null);
        } else if ("officer".equals(standing)) {
            ok = rustPlusService.applyStandingOp(userId, "officer", steamId, null);
        } else {
            return ResponseEntity.badRequest().body("standing must be trusted, officer or none");
        }
        if (!ok) return ResponseEntity.badRequest().build();
        rustPlusService.pushAuthStateForOwner(userId);
        return ResponseEntity.ok("success");
    }

    // --- notifications ---

    public ResponseEntity<?> listNotifications(String userId) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("unread", notificationRepository.countByUserIdAndReadFalse(userId));
        out.put("notifications",
                notificationRepository.findByUserIdOrderByCreatedAtDesc(userId, PageRequest.of(0, NOTIFICATION_PAGE)));
        return ResponseEntity.ok(out);
    }

    public ResponseEntity<String> markAllRead(String userId) {
        List<UserNotification> page =
                notificationRepository.findByUserIdOrderByCreatedAtDesc(userId, PageRequest.of(0, NOTIFICATION_PAGE));
        for (UserNotification n : page) {
            if (!n.isRead()) {
                n.setRead(true);
                notificationRepository.save(n);
            }
        }
        return ResponseEntity.ok("success");
    }

    /** Persist + push one notification (the header bell learns it live). */
    private void notify(User to, String kind, Map<String, String> payload) {
        UserNotification saved = notificationRepository.save(
                new UserNotification(to.getId(), kind, new HashMap<>(payload), System.currentTimeMillis()));
        Map<String, Object> envelope = new LinkedHashMap<>();
        envelope.put("type", "notification");
        envelope.put("unread", notificationRepository.countByUserIdAndReadFalse(to.getId()));
        envelope.put("notification", saved);
        eventHandler.sendEnvelopeToUser(to.getUsername(), envelope);
    }

    // --- account deletion cascade ---

    /**
     * Everything friendship-shaped that mentions this account: requests,
     * friendships, notifications, and this steamId on every OTHER user's
     * standing lists (their bots' role gates must stop honouring it).
     */
    public void purgeUser(User user) {
        requestRepository.deleteByFromUserIdOrToUserId(user.getId(), user.getId());
        friendshipRepository.deleteByUserAOrUserB(user.getId(), user.getId());
        notificationRepository.deleteByUserId(user.getId());
        String steamId = user.getSteamId();
        if (steamId != null && !steamId.isBlank()) {
            org.springframework.data.mongodb.core.query.Query holders =
                    org.springframework.data.mongodb.core.query.Query.query(
                            new org.springframework.data.mongodb.core.query.Criteria().orOperator(
                                    org.springframework.data.mongodb.core.query.Criteria.where("trustedSteamIds").is(steamId),
                                    org.springframework.data.mongodb.core.query.Criteria.where("officerSteamIds").is(steamId)));
            org.springframework.data.mongodb.core.query.Update pull =
                    new org.springframework.data.mongodb.core.query.Update()
                            .pull("trustedSteamIds", steamId)
                            .pull("officerSteamIds", steamId);
            if (steamId.indexOf('.') < 0 && steamId.charAt(0) != '$') {
                pull.unset("standingNames." + steamId);
            }
            mongoTemplate.updateMulti(holders, pull, User.class);
            mongoTemplate.updateMulti(
                    org.springframework.data.mongodb.core.query.Query.query(
                            org.springframework.data.mongodb.core.query.Criteria.where("dashboardShareSteamIds").is(steamId)),
                    new org.springframework.data.mongodb.core.query.Update().pull("dashboardShareSteamIds", steamId),
                    nrck.rustplusBackend.model.RustPlusBot.class);
        }
    }
}
