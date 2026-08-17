package nrck.rustplusBackend.service;

import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.RustPlusEventHandler;
import nrck.rustplusBackend.UsrDetails;
import nrck.rustplusBackend.model.RustDevice;
import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.ChatLogRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.Authentication;
import org.springframework.web.client.RestTemplate;

import java.util.List;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.*;

/**
 * The heartbeat endpoints were converted to targeted {@code $set} long ago; the
 * mutations a PERSON triggers still read the document, changed it in memory and
 * {@code save()}d the whole thing back. {@code RustPlusBot} has no
 * {@code @Version}, so that is a full replace with no optimistic locking — and
 * while a bot runs, the node is continuously writing trackedPlayers,
 * teamLastOnline, deviceGroups and wipeState to the same document.
 *
 * <p>So anything the node wrote between a user path's read and its save was
 * silently rolled back: a {@code !track} added seconds before a re-pair, a wipe
 * fingerprint overwritten so the next pass re-detects the wipe, one of two
 * near-simultaneous {@code !add}s on a shared bot — both answered "saved".
 *
 * <p>These tests assert the SHAPE of the write, which is the only thing that
 * makes the difference: a field-scoped update cannot clobber a field it does not
 * name.
 */
class BotWriteScopeTest {

    private BotRepository botRepository;
    private UserRepository userRepository;
    private MongoTemplate mongoTemplate;
    private RustPlusService service;

    @BeforeEach
    void setUp() {
        botRepository = mock(BotRepository.class);
        userRepository = mock(UserRepository.class);
        mongoTemplate = mock(MongoTemplate.class);
        service = new RustPlusService(
                mock(BackendConfig.BotConfig.class),
                mock(RestTemplate.class),
                botRepository,
                userRepository,
                mock(RustPlusEventHandler.class),
                mock(CacheService.class),
                mock(ChatLogRepository.class),
                mock(RestoreExecutor.class),
                mongoTemplate,
                mock(BotAccessPolicy.class),
                mock(PresenceService.class),
                mock(org.springframework.context.ApplicationEventPublisher.class));
    }

    private static Authentication auth(String userId) {
        UsrDetails details = new UsrDetails(userId, userId, "x", List.of(), 0, true, userId);
        return new UsernamePasswordAuthenticationToken(details, null, details.getAuthorities());
    }

    private RustPlusBot bot(String id, String ownerId) {
        RustPlusBot bot = new RustPlusBot();
        bot.setId(id);
        bot.setOwnerId(ownerId);
        bot.setAllowedUsers(new java.util.ArrayList<>());
        when(botRepository.findById(id)).thenReturn(Optional.of(bot));
        return bot;
    }

    private User user(String id, String username) {
        User user = new User();
        user.setId(id);
        user.setUsername(username);
        when(userRepository.findByUsername(username)).thenReturn(Optional.of(user));
        return user;
    }

    private Update capturedUpdate() {
        ArgumentCaptor<Update> update = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate).updateFirst(any(Query.class), update.capture(), eq(RustPlusBot.class));
        return update.getValue();
    }

    @Test
    void sharingABotAddsOneUserRatherThanRewritingTheDocument() {
        bot("b1", "owner");
        user("u2", "friend");

        service.addUserToBot(auth("owner"), "b1", "friend");

        assertTrue(capturedUpdate().toString().contains("$addToSet"));
        verify(botRepository, never()).save(any());
    }

    /** The owner already has access, so adding them is not a write at all. */
    @Test
    void sharingWithTheOwnerWritesNothing() {
        bot("b1", "owner");
        user("owner", "owner");

        service.addUserToBot(auth("owner"), "b1", "owner");

        verifyNoInteractions(mongoTemplate);
        verify(botRepository, never()).save(any());
    }

    @Test
    void unsharingPullsOneUser() {
        bot("b1", "owner");
        user("u2", "friend");

        service.removeUserFromBot(auth("owner"), "b1", "friend");

        assertTrue(capturedUpdate().toString().contains("$pull"));
        verify(botRepository, never()).save(any());
    }

    @Test
    void addingADeviceTouchesOnlyThatDevicesKey() {
        bot("b1", "owner");

        service.addDevice(auth("owner"), "b1", new RustDevice("12345", "front door"));

        String update = capturedUpdate().toString();
        assertTrue(update.contains("devices.12345"), update);
        assertFalse(update.contains("trackedPlayers"), update);
        verify(botRepository, never()).save(any());
    }

    /**
     * A device id is a numeric Rust entity id, so a dotted path is always safe —
     * but if one ever were not, a whole-document write is the honest fallback
     * rather than a silently malformed update.
     */
    @Test
    void anUnaddressableDeviceIdFallsBackToAFullSave() {
        RustPlusBot target = bot("b1", "owner");

        service.addDevice(auth("owner"), "b1", new RustDevice("weird.id", "x"));

        verifyNoInteractions(mongoTemplate);
        verify(botRepository).save(target);
    }

    @Test
    void removingADeviceUnsetsItsKeyAndPrunesTheGroups() {
        RustPlusBot target = bot("b1", "owner");
        target.addDevice(new RustDevice("12345", "front door"));

        service.removeDevice(auth("owner"), "b1", "12345");

        String update = capturedUpdate().toString();
        assertTrue(update.contains("$unset"), update);
        assertTrue(update.contains("devices.12345"), update);
        // The group prune must be a $pull of the dead id, NOT a rewrite of the
        // whole deviceGroups map from a POJO read at the start of the request:
        // that would silently discard a teammate's concurrent !newgroup.
        assertFalse(update.contains("$set"), update);
    }

    @Test
    void removingADeviceThatIsInAGroupPullsItFromThatGroupOnly() {
        RustPlusBot target = bot("b1", "owner");
        target.addDevice(new RustDevice("12345", "front door"));
        java.util.HashMap<String, nrck.rustplusBackend.model.DeviceGroup> groups = new java.util.HashMap<>();
        nrck.rustplusBackend.model.DeviceGroup g = new nrck.rustplusBackend.model.DeviceGroup();
        g.setDevices(new java.util.ArrayList<>(java.util.List.of("12345")));
        groups.put("doors", g);
        target.setDeviceGroups(groups);

        service.removeDevice(auth("owner"), "b1", "12345");

        String update = capturedUpdate().toString();
        assertTrue(update.contains("$pull"), update);
        assertTrue(update.contains("deviceGroups.doors.devices"), update);
    }

    @Test
    void aWipePurgeClearsDevicesAndGroupsAndNothingElse() {
        RustPlusBot target = bot("b1", "owner");
        target.addDevice(new RustDevice("12345", "front door"));

        service.clearDevices(auth("owner"), "b1");

        String update = capturedUpdate().toString();
        assertTrue(update.contains("devices"), update);
        assertTrue(update.contains("deviceGroups"), update);
        assertFalse(update.contains("wipeState"), update);
        verify(botRepository, never()).save(any());
    }

    /** The deletion cascade is the same shape as the user-facing unshare. */
    @Test
    void revokingSharedAccessPullsRatherThanSaves() {
        RustPlusBot target = bot("b1", "owner");
        target.addAllowedUser("u2");

        service.revokeSharedAccess(target, "u2");

        assertTrue(capturedUpdate().toString().contains("$pull"));
        verify(botRepository, never()).save(any());
    }
}
