package nrck.rustplusBackend.controller;

import nrck.rustplusBackend.UsrDetails;
import nrck.rustplusBackend.service.FriendService;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

import java.util.Map;

/**
 * Friends, the standing-list panel and the notification bell — all
 * account-scoped, identity always from the session (never a parameter).
 * Covered by SecurityConfig's anyRequest().authenticated().
 */
@RestController
public class FriendController {

    private final FriendService friendService;

    public FriendController(FriendService friendService) {
        this.friendService = friendService;
    }

    private static String userId(Authentication auth) {
        return ((UsrDetails) auth.getPrincipal()).usrId();
    }

    @PostMapping("/friends/request")
    public ResponseEntity<String> request(Authentication auth, @RequestBody Map<String, String> body) {
        return friendService.sendRequest(userId(auth), body.get("username"));
    }

    @PostMapping("/friends/accept")
    public ResponseEntity<String> accept(Authentication auth, @RequestBody Map<String, String> body) {
        return friendService.accept(userId(auth), body.get("username"));
    }

    @PostMapping("/friends/decline")
    public ResponseEntity<String> decline(Authentication auth, @RequestBody Map<String, String> body) {
        return friendService.decline(userId(auth), body.get("username"));
    }

    @DeleteMapping("/friends/{username}")
    public ResponseEntity<String> unfriend(Authentication auth, @PathVariable String username) {
        return friendService.unfriend(userId(auth), username);
    }

    @GetMapping("/friends")
    public ResponseEntity<?> friends(Authentication auth) {
        return friendService.listFriends(userId(auth));
    }

    @GetMapping("/trust")
    public ResponseEntity<?> standing(Authentication auth) {
        return friendService.listStanding(userId(auth));
    }

    @PutMapping("/trust/{steamId}")
    public ResponseEntity<String> setStanding(Authentication auth, @PathVariable String steamId,
                                              @RequestBody Map<String, String> body) {
        return friendService.setStanding(userId(auth), steamId, body.get("standing"));
    }

    @GetMapping("/notifications")
    public ResponseEntity<?> notifications(Authentication auth) {
        return friendService.listNotifications(userId(auth));
    }

    @PostMapping("/notifications/read")
    public ResponseEntity<String> markRead(Authentication auth) {
        return friendService.markAllRead(userId(auth));
    }
}
