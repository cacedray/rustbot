package nrck.rustplusBackend.controller;

import nrck.rustplusBackend.model.RustPlusCredentials;
import nrck.rustplusBackend.model.RustPlusLinkRequest;
import nrck.rustplusBackend.service.UserService;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/user")
public class UserController {

    private final UserService userService;

    public UserController(UserService userService) {
        this.userService = userService;
    }

    @GetMapping("/genToken")
    public ResponseEntity<String> genToken(Authentication authentication) {
        return ResponseEntity.ok(userService.generateRegistrationToken(authentication));
    }

    @PostMapping("/addAuthority")
    public ResponseEntity<String> addAuthority(Authentication authentication, @RequestBody String authority) {
        return ResponseEntity.ok(userService.addAuthorities(authentication, authority));
    }

    @GetMapping("/testToken")
    public ResponseEntity<String> testToken(Authentication authentication, @RequestParam String token) {
        return ResponseEntity.ok(userService.testToken(token));
    }

    @PostMapping("/upCred")
    public ResponseEntity<String> uploadRustPlusCred(Authentication authentication, @RequestBody RustPlusCredentials credentials) {
        return userService.uploadCredentials(authentication, credentials);
    }

    @PostMapping("/linkRustPlus")
    public ResponseEntity<String> linkRustPlus(Authentication authentication, @RequestBody RustPlusLinkRequest request) {
        return userService.linkRustPlus(authentication, request.getAuthToken());
    }

    @GetMapping("/getCred")
    public ResponseEntity<RustPlusCredentials> getRustPlusCred(Authentication authentication) {
        return userService.getFcmCred(authentication);
    }

    @GetMapping("/fcmListen")
    public ResponseEntity<String> startFCMListener(Authentication authentication) {
        return userService.startFCMListener(authentication);
    }

    @GetMapping("/getFCMState")
    public ResponseEntity<String> getFcmListeningState(Authentication authentication){
        return userService.getFCMListeningState(authentication);
    }


}
