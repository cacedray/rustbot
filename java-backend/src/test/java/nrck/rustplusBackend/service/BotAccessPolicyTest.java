package nrck.rustplusBackend.service;

import nrck.rustplusBackend.model.Friendship;
import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.FriendshipRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

/**
 * The role ACL (friends & roles): a friend / trusted / admin of the owner
 * keeps a bot's dashboard after they leave the team once the sticky share is
 * written; wipe-auth is live-team only; writes need standing; start/stop
 * needs the officer flag. These rules gate real user data (map, team
 * positions), so the shape of each tier is pinned here.
 */
class BotAccessPolicyTest {

    private UserRepository userRepository;
    private FriendshipRepository friendshipRepository;
    private BotAccessPolicy policy;

    private User owner;
    private User friend;
    private RustPlusBot bot;

    @BeforeEach
    void setUp() {
        userRepository = mock(UserRepository.class);
        friendshipRepository = mock(FriendshipRepository.class);
        policy = new BotAccessPolicy(userRepository, friendshipRepository);

        owner = new User();
        owner.setId("owner");
        owner.setUsername("nils");
        owner.setTrustedSteamIds(new ArrayList<>(List.of("765TRUSTED")));
        owner.setOfficerSteamIds(new ArrayList<>(List.of("765OFFICER")));
        when(userRepository.findById("owner")).thenReturn(Optional.of(owner));

        friend = new User();
        friend.setId("friend");
        friend.setUsername("timo");
        friend.setSteamId("765TRUSTED");
        friend.setGrantedAuthorities(new ArrayList<>());

        bot = new RustPlusBot();
        bot.setId("b1");
        bot.setOwnerId("owner");
        bot.setAllowedUsers(new ArrayList<>());
        bot.setTeamSteamIds(new ArrayList<>(List.of("765TRUSTED", "765OFFICER")));
        bot.setDashboardShareSteamIds(new ArrayList<>());
        bot.setWipeAuthSteamIds(new ArrayList<>());
    }

    private void befriend(String a, String b) {
        Friendship f = new Friendship(a, b, 0);
        when(friendshipRepository.findByUserAOrUserB(a, a)).thenReturn(List.of(f));
        when(friendshipRepository.findByUserAOrUserB(b, b)).thenReturn(List.of(f));
    }

    private User stranger(String steamId) {
        User u = new User();
        u.setId("stranger-" + steamId);
        u.setSteamId(steamId);
        u.setGrantedAuthorities(new ArrayList<>());
        return u;
    }

    @Test
    void aFriendOnTheTeamMayViewEvenBeforeSticky() {
        befriend("owner", "friend");
        assertTrue(policy.canView(bot, friend));
    }

    @Test
    void aFriendKeepsViewAfterLeavingOnceSticky() {
        befriend("owner", "friend");
        bot.setDashboardShareSteamIds(new ArrayList<>(List.of("765TRUSTED")));
        bot.setTeamSteamIds(new ArrayList<>());
        assertTrue(policy.canView(bot, friend), "kicked for space / new team must not drop the share");
    }

    @Test
    void aFriendOffTheTeamWithoutStickyCannotView() {
        befriend("owner", "friend");
        bot.setTeamSteamIds(new ArrayList<>());
        assertFalse(policy.canView(bot, friend), "never associated with this bot");
    }

    @Test
    void friendshipDoesNotReachTheOwnersOtherBots() {
        befriend("owner", "friend");
        RustPlusBot other = new RustPlusBot();
        other.setId("b2");
        other.setOwnerId("owner");
        other.setAllowedUsers(new ArrayList<>());
        other.setTeamSteamIds(new ArrayList<>());
        other.setDashboardShareSteamIds(new ArrayList<>());
        assertFalse(policy.canView(other, friend));
    }

    @Test
    void aNonFriendWithoutStandingOnTheTeamSeesNothing() {
        User rando = stranger("765RANDO");
        bot.setTeamSteamIds(new ArrayList<>(List.of("765RANDO")));
        assertFalse(policy.canView(bot, rando));
    }

    @Test
    void aTrustedNonFriendOnTheTeamMayView() {
        // 765TRUSTED is on the owner's standing list, no friendship.
        assertTrue(policy.canView(bot, friend));
    }

    @Test
    void aTrustedNonFriendKeepsViewAfterLeavingOnceSticky() {
        bot.setDashboardShareSteamIds(new ArrayList<>(List.of("765TRUSTED")));
        bot.setTeamSteamIds(new ArrayList<>());
        assertTrue(policy.canView(bot, friend));
    }

    @Test
    void anOfficerNonFriendKeepsViewAfterLeavingOnceSticky() {
        User officer = stranger("765OFFICER");
        bot.setDashboardShareSteamIds(new ArrayList<>(List.of("765OFFICER")));
        bot.setTeamSteamIds(new ArrayList<>());
        assertTrue(policy.canView(bot, officer));
    }

    @Test
    void wipeAuthOnTeamMayView_offTeamMayNot() {
        User authed = stranger("765AUTH");
        bot.setWipeAuthSteamIds(new ArrayList<>(List.of("765AUTH")));
        bot.setTeamSteamIds(new ArrayList<>(List.of("765AUTH")));
        assertTrue(policy.canView(bot, authed), "auth dashboard only while on this team");

        bot.setTeamSteamIds(new ArrayList<>());
        assertFalse(policy.canView(bot, authed), "leaving the team drops wipe-auth view");
    }

    @Test
    void wipeAuthDoesNotStickEvenIfListed() {
        User authed = stranger("765AUTH");
        bot.setWipeAuthSteamIds(new ArrayList<>(List.of("765AUTH")));
        bot.setDashboardShareSteamIds(new ArrayList<>(List.of("765AUTH")));
        bot.setTeamSteamIds(new ArrayList<>());
        assertFalse(policy.canView(bot, authed), "wipe-auth is not a sticky qualifier");
    }

    @Test
    void bypassAuthDoesNotGrantDashboard() {
        User rando = stranger("765RANDO");
        bot.setAuthBypassed(true);
        bot.setTeamSteamIds(new ArrayList<>(List.of("765RANDO")));
        assertFalse(policy.canView(bot, rando));
    }

    @Test
    void theWhitelistStillGrantsViewWithoutFriendshipOrTeam() {
        bot.setAllowedUsers(new ArrayList<>(List.of("friend")));
        bot.setTeamSteamIds(new ArrayList<>());
        assertTrue(policy.canView(bot, friend));
    }

    @Test
    void inputNeedsStanding_untrustRevokesItWhileViewRemains() {
        befriend("owner", "friend");
        assertTrue(policy.canInput(bot, friend), "trusted friend on the team may input");

        owner.setTrustedSteamIds(new ArrayList<>());
        assertFalse(policy.canInput(bot, friend), "view-only after untrust");
        assertTrue(policy.canView(bot, friend), "still a friend on the team, still views");
    }

    @Test
    void unfriendWithoutStandingLosesStickyView() {
        bot.setDashboardShareSteamIds(new ArrayList<>(List.of("765TRUSTED")));
        bot.setTeamSteamIds(new ArrayList<>());
        owner.setTrustedSteamIds(new ArrayList<>());
        owner.setOfficerSteamIds(new ArrayList<>());
        assertFalse(policy.canView(bot, friend), "owner removed both grants");
    }

    @Test
    void unfriendWhileStillTrustedKeepsStickyView() {
        bot.setDashboardShareSteamIds(new ArrayList<>(List.of("765TRUSTED")));
        bot.setTeamSteamIds(new ArrayList<>());
        assertTrue(policy.canView(bot, friend), "standing left in place keeps the share");
    }

    @Test
    void whitelistedButNotTrustedIsViewOnly() {
        bot.setAllowedUsers(new ArrayList<>(List.of("guest")));
        User guest = stranger("765STRANGER");
        guest.setId("guest");
        assertTrue(policy.canView(bot, guest));
        assertFalse(policy.canInput(bot, guest));
        assertFalse(policy.canPower(bot, guest));
    }

    @Test
    void powerIsOfficersOnly() {
        befriend("owner", "friend");
        assertFalse(policy.canPower(bot, friend), "trusted is not enough for start/stop");

        friend.setSteamId("765OFFICER");
        assertTrue(policy.canPower(bot, friend));
        assertTrue(policy.canInput(bot, friend), "officer implies input");
    }

    @Test
    void ownerAndAdminPassEverything() {
        assertTrue(policy.canView(bot, owner));
        assertTrue(policy.canInput(bot, owner));
        assertTrue(policy.canPower(bot, owner));

        User admin = new User();
        admin.setId("admin");
        admin.setGrantedAuthorities(new ArrayList<>());
        admin.addAuthority("admin");
        assertTrue(policy.canView(bot, admin));
        assertTrue(policy.canPower(bot, admin));
    }

    @Test
    void aUserWithoutSteamCannotRideTheFriendShare() {
        befriend("owner", "friend");
        friend.setSteamId(null);
        assertFalse(policy.canView(bot, friend));
    }
}
