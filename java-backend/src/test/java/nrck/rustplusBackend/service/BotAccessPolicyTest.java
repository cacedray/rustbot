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
 * The role ACL (friends & roles): a friend of the owner sees a bot's dashboard
 * ONLY while on that bot's live team, writes need the owner's standing list,
 * and start/stop needs the officer flag. These rules gate real user data
 * (map, team positions), so the shape of each tier is pinned here.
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
    }

    private void befriend(String a, String b) {
        Friendship f = new Friendship(a, b, 0);
        when(friendshipRepository.findByUserAOrUserB(a, a)).thenReturn(List.of(f));
        when(friendshipRepository.findByUserAOrUserB(b, b)).thenReturn(List.of(f));
    }

    @Test
    void aFriendOnTheTeamMayView_offTheTeamMayNot() {
        befriend("owner", "friend");
        assertTrue(policy.canView(bot, friend));

        bot.setTeamSteamIds(new ArrayList<>()); // left the team
        assertFalse(policy.canView(bot, friend), "not on the team, no auto view");
    }

    @Test
    void friendshipDoesNotReachTheOwnersOtherBots() {
        befriend("owner", "friend");
        RustPlusBot other = new RustPlusBot();
        other.setId("b2");
        other.setOwnerId("owner");
        other.setAllowedUsers(new ArrayList<>());
        other.setTeamSteamIds(new ArrayList<>()); // friend not on THIS team
        assertFalse(policy.canView(other, friend));
    }

    @Test
    void aNonFriendOnTheTeamSeesNothing() {
        // On the team, but no accepted friendship with the owner.
        assertFalse(policy.canView(bot, friend));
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

        owner.setTrustedSteamIds(new ArrayList<>()); // untrusted on the panel
        assertFalse(policy.canInput(bot, friend), "view-only after untrust");
        assertTrue(policy.canView(bot, friend), "still on the team, still views");
    }

    @Test
    void whitelistedButNotTrustedIsViewOnly() {
        bot.setAllowedUsers(new ArrayList<>(List.of("stranger")));
        User stranger = new User();
        stranger.setId("stranger");
        stranger.setSteamId("765STRANGER");
        stranger.setGrantedAuthorities(new ArrayList<>());
        assertTrue(policy.canView(bot, stranger));
        assertFalse(policy.canInput(bot, stranger));
        assertFalse(policy.canPower(bot, stranger));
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
