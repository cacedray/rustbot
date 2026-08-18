package nrck.rustplusBackend.service;

import nrck.rustplusBackend.model.Friendship;
import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.FriendshipRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.springframework.stereotype.Component;

import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * The ONE statement of who may do what with a bot (friends & roles).
 *
 * <p>Three tiers, each implying the one above it in reach:
 * <ul>
 * <li><b>canView</b> — admin, owner, whitelist ({@code allowedUsers}), a friend
 *     / trusted / admin of the owner who is on this bot's live team <em>or</em>
 *     on its sticky share list ({@code dashboardShareSteamIds}), or someone
 *     {@code !auth}'ed for this wipe who is currently on the live team.
 *     Sticky share is written when a qualifier is seen on the team (including
 *     the roster push that removes them) and is never cleared by leaving the
 *     group: kicked-for-space and a new team after the leader went offline
 *     must not take the dashboard away. The owner drops it in settings
 *     (unfriend <em>and</em> untrust; either grant left in place keeps the
 *     share). {@code !auth} is not sticky. {@code !bypassauth} is chat-only.</li>
 * <li><b>canInput</b> — owner/admin, or a viewer whose steamId is on the
 *     owner's standing list (trusted or officer): switches, chat, track-group
 *     edits. The whitelist grants VIEW only — writes always need standing.</li>
 * <li><b>canPower</b> — owner/admin, or a viewer the owner made OFFICER:
 *     start/stop. Trusted friends cannot power-cycle the bot.</li>
 * </ul>
 *
 * <p>Depends on repositories only, so both {@code RustPlusService} and
 * {@code DashboardStreamService} can use it without closing the bean cycle
 * that keeps those two apart (RustPlusService -> RustPlusEventHandler ->
 * DashboardStreamService).
 */
@Component
public class BotAccessPolicy {

    private final UserRepository userRepository;
    private final FriendshipRepository friendshipRepository;

    public BotAccessPolicy(UserRepository userRepository, FriendshipRepository friendshipRepository) {
        this.userRepository = userRepository;
        this.friendshipRepository = friendshipRepository;
    }

    public boolean isAdmin(User user) {
        return user != null && user.getGrantedAuthorities() != null && user.getGrantedAuthorities().stream()
                .anyMatch(a -> "admin".equals(a.getAuthority()));
    }

    /** User ids of everyone this user has an accepted friendship with. */
    public Set<String> friendIdsOf(String userId) {
        Set<String> ids = new HashSet<>();
        for (Friendship f : friendshipRepository.findByUserAOrUserB(userId, userId)) {
            ids.add(f.otherThan(userId));
        }
        return ids;
    }

    /**
     * Friend of the owner, or on the owner's standing list (trusted / officer).
     * The sticky dashboard share is only written for this set, never for
     * wipe-auth-only teammates.
     */
    public boolean qualifiesForDashboardShare(User owner, String steamId, Set<String> ownerFriendSteamIds) {
        if (steamId == null || steamId.isBlank()) return false;
        if (onStandingList(owner, steamId, false)) return true;
        return ownerFriendSteamIds != null && ownerFriendSteamIds.contains(steamId);
    }

    // --- one-shot forms (per-request gates; load owner + friendship themselves) ---

    public boolean canView(RustPlusBot bot, User user) {
        return canView(bot, user, ownerOf(bot), friendIdsOf(user.getId()));
    }

    public boolean canInput(RustPlusBot bot, User user) {
        return canInput(bot, user, ownerOf(bot), friendIdsOf(user.getId()));
    }

    public boolean canPower(RustPlusBot bot, User user) {
        return canPower(bot, user, ownerOf(bot), friendIdsOf(user.getId()));
    }

    // --- prefetched forms (list builds; caller supplies owner + friend set) ---

    public boolean canView(RustPlusBot bot, User user, Set<String> friendIds) {
        return canView(bot, user, ownerOf(bot), friendIds);
    }

    public boolean canView(RustPlusBot bot, User user, User owner, Set<String> friendIds) {
        if (isAdmin(user) || bot.hasAccess(user.getId())) return true;
        String steamId = user.getSteamId();
        if (steamId == null) return false;
        boolean onTeam = hasSteam(bot.getTeamSteamIds(), steamId);
        boolean sticky = hasSteam(bot.getDashboardShareSteamIds(), steamId);
        boolean qualifies = (friendIds != null && friendIds.contains(bot.getOwnerId()))
                || onStandingList(owner, steamId, false);
        if (qualifies && (onTeam || sticky)) return true;
        return onTeam && hasSteam(bot.getWipeAuthSteamIds(), steamId);
    }

    public boolean canInput(RustPlusBot bot, User user, User owner, Set<String> friendIds) {
        if (isAdmin(user) || bot.isBotOwner(user.getId())) return true;
        if (!canView(bot, user, owner, friendIds)) return false;
        return onStandingList(owner, user.getSteamId(), false);
    }

    public boolean canPower(RustPlusBot bot, User user, User owner, Set<String> friendIds) {
        if (isAdmin(user) || bot.isBotOwner(user.getId())) return true;
        if (!canView(bot, user, owner, friendIds)) return false;
        return onStandingList(owner, user.getSteamId(), true);
    }

    private static boolean hasSteam(List<String> ids, String steamId) {
        return ids != null && ids.contains(steamId);
    }

    private boolean onStandingList(User owner, String steamId, boolean officerOnly) {
        if (owner == null || steamId == null) return false;
        boolean officer = owner.getOfficerSteamIds() != null && owner.getOfficerSteamIds().contains(steamId);
        if (officerOnly) return officer;
        return officer || (owner.getTrustedSteamIds() != null && owner.getTrustedSteamIds().contains(steamId));
    }

    private User ownerOf(RustPlusBot bot) {
        return userRepository.findById(bot.getOwnerId()).orElse(null);
    }
}
