package nrck.rustplusBackend.service;

import nrck.rustplusBackend.model.Friendship;
import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.FriendshipRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.springframework.stereotype.Component;

import java.util.HashSet;
import java.util.Set;

/**
 * The ONE statement of who may do what with a bot (friends & roles).
 *
 * <p>Three tiers, each implying the one above it in reach:
 * <ul>
 * <li><b>canView</b> — admin, owner, whitelist ({@code allowedUsers}), or an
 *     accepted FRIEND of the owner whose steamId is currently on this bot's
 *     team ({@code teamSteamIds}). Friendship alone shares nothing; the team
 *     is what scopes it to one bot.</li>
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

    // --- one-shot forms (per-request gates; load owner + friendship themselves) ---

    public boolean canView(RustPlusBot bot, User user) {
        return canView(bot, user, friendIdsOf(user.getId()));
    }

    public boolean canInput(RustPlusBot bot, User user) {
        return canInput(bot, user, ownerOf(bot), friendIdsOf(user.getId()));
    }

    public boolean canPower(RustPlusBot bot, User user) {
        return canPower(bot, user, ownerOf(bot), friendIdsOf(user.getId()));
    }

    // --- prefetched forms (list builds; caller supplies owner + friend set) ---

    public boolean canView(RustPlusBot bot, User user, Set<String> friendIds) {
        if (isAdmin(user) || bot.hasAccess(user.getId())) return true;
        return friendOnTeam(bot, user, friendIds);
    }

    public boolean canInput(RustPlusBot bot, User user, User owner, Set<String> friendIds) {
        if (isAdmin(user) || bot.isBotOwner(user.getId())) return true;
        if (!canView(bot, user, friendIds)) return false;
        return onStandingList(owner, user.getSteamId(), false);
    }

    public boolean canPower(RustPlusBot bot, User user, User owner, Set<String> friendIds) {
        if (isAdmin(user) || bot.isBotOwner(user.getId())) return true;
        if (!canView(bot, user, friendIds)) return false;
        return onStandingList(owner, user.getSteamId(), true);
    }

    /** An accepted friend of the owner, while their steamId is on this bot's team. */
    private boolean friendOnTeam(RustPlusBot bot, User user, Set<String> friendIds) {
        if (user.getSteamId() == null || bot.getTeamSteamIds() == null) return false;
        if (!bot.getTeamSteamIds().contains(user.getSteamId())) return false;
        return friendIds.contains(bot.getOwnerId());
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
