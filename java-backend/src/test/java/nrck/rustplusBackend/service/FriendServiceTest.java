package nrck.rustplusBackend.service;

import nrck.rustplusBackend.RustPlusEventHandler;
import nrck.rustplusBackend.model.FriendRequest;
import nrck.rustplusBackend.model.Friendship;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.FriendRequestRepository;
import nrck.rustplusBackend.repo.FriendshipRepository;
import nrck.rustplusBackend.repo.UserNotificationRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;

import java.util.List;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.*;

/**
 * The friendship flows and their side effects on the standing lists: accepting
 * trusts BOTH ways, unfriending leaves standing alone (the panel's per-row
 * setting is the revoke), and requests are Steam-linked accounts only. Sticky
 * dashboard share is asked to requalify on unfriend, not dropped blindly.
 */
class FriendServiceTest {

    private UserRepository userRepository;
    private FriendRequestRepository requestRepository;
    private FriendshipRepository friendshipRepository;
    private UserNotificationRepository notificationRepository;
    private RustPlusService rustPlusService;
    private FriendService service;

    private User alice;
    private User bob;

    @BeforeEach
    void setUp() {
        userRepository = mock(UserRepository.class);
        requestRepository = mock(FriendRequestRepository.class);
        friendshipRepository = mock(FriendshipRepository.class);
        notificationRepository = mock(UserNotificationRepository.class);
        rustPlusService = mock(RustPlusService.class);
        when(notificationRepository.save(any())).thenAnswer(inv -> inv.getArgument(0));
        service = new FriendService(userRepository, requestRepository, friendshipRepository,
                notificationRepository, mock(BotRepository.class), rustPlusService,
                mock(RustPlusEventHandler.class), mock(PresenceService.class), mock(MongoTemplate.class));

        alice = user("a1", "alice", "765A");
        bob = user("b1", "bob", "765B");
    }

    private User user(String id, String username, String steamId) {
        User u = new User();
        u.setId(id);
        u.setUsername(username);
        u.setSteamId(steamId);
        u.setSteamName(username + "-persona");
        when(userRepository.findById(id)).thenReturn(Optional.of(u));
        when(userRepository.findByUsername(username)).thenReturn(Optional.of(u));
        return u;
    }

    @Test
    void acceptingTrustsBothSidesAndSharesBothBotLists() {
        when(requestRepository.findByFromUserIdAndToUserId("b1", "a1"))
                .thenReturn(Optional.of(new FriendRequest("b1", "a1", 0)));

        ResponseEntity<String> answer = service.accept("a1", "bob");

        assertEquals(HttpStatus.OK, answer.getStatusCode());
        verify(friendshipRepository).save(any(Friendship.class));
        verify(rustPlusService).applyStandingOp("a1", "trust", "765B", "bob-persona");
        verify(rustPlusService).applyStandingOp("b1", "trust", "765A", "alice-persona");
        verify(rustPlusService).pushAuthStateForOwner("a1");
        verify(rustPlusService).pushAuthStateForOwner("b1");
        verify(rustPlusService).stickifyDashboardShare("a1", "765B");
        verify(rustPlusService).stickifyDashboardShare("b1", "765A");
        verify(rustPlusService).pushBotListTo("alice");
        verify(rustPlusService).pushBotListTo("bob");
    }

    @Test
    void unfriendingLeavesStanding_andAsksShareToRequalify() {
        Friendship f = new Friendship("a1", "b1", 0);
        when(friendshipRepository.findByUserAAndUserB(Friendship.lo("a1", "b1"), Friendship.hi("a1", "b1")))
                .thenReturn(Optional.of(f));

        ResponseEntity<String> answer = service.unfriend("a1", "bob");

        assertEquals(HttpStatus.OK, answer.getStatusCode());
        verify(friendshipRepository).delete(f);
        verify(rustPlusService, never()).applyStandingOp(any(), eq("untrust"), any(), any());
        verify(rustPlusService).dropDashboardShareIfUnqualified("a1", "765B");
        verify(rustPlusService).dropDashboardShareIfUnqualified("b1", "765A");
        verify(rustPlusService).pushBotListTo("alice");
        verify(rustPlusService).pushBotListTo("bob");
    }

    @Test
    void requestsNeedSteamOnBothSides() {
        bob.setSteamId(null);
        ResponseEntity<String> answer = service.sendRequest("a1", "bob");
        assertEquals(HttpStatus.BAD_REQUEST, answer.getStatusCode());
        verify(requestRepository, never()).save(any());
    }

    @Test
    void selfRequestsAndDuplicatesAreRefused() {
        assertEquals(HttpStatus.BAD_REQUEST, service.sendRequest("a1", "alice").getStatusCode());

        when(requestRepository.findByFromUserIdAndToUserId("a1", "b1"))
                .thenReturn(Optional.of(new FriendRequest("a1", "b1", 0)));
        assertEquals(HttpStatus.CONFLICT, service.sendRequest("a1", "bob").getStatusCode());
    }

    @Test
    void aRequestMeetingItsMirrorBecomesTheAccept() {
        when(requestRepository.findByFromUserIdAndToUserId("b1", "a1"))
                .thenReturn(Optional.of(new FriendRequest("b1", "a1", 0)));

        ResponseEntity<String> answer = service.sendRequest("a1", "bob");

        assertEquals(HttpStatus.OK, answer.getStatusCode());
        verify(friendshipRepository).save(any(Friendship.class));
    }

    @Test
    void aRequestNotifiesTheTarget() {
        ResponseEntity<String> answer = service.sendRequest("a1", "bob");
        assertEquals(HttpStatus.OK, answer.getStatusCode());
        verify(requestRepository).save(any(FriendRequest.class));
        verify(notificationRepository).save(argThat(n -> "friend_request".equals(n.getKind())
                && "b1".equals(n.getUserId())));
    }

    @Test
    void purgeRemovesRequestsFriendshipsAndNotifications() {
        service.purgeUser(alice);
        verify(requestRepository).deleteByFromUserIdOrToUserId("a1", "a1");
        verify(friendshipRepository).deleteByUserAOrUserB("a1", "a1");
        verify(notificationRepository).deleteByUserId("a1");
    }
}
