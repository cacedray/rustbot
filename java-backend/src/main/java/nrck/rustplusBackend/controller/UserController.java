package nrck.rustplusBackend.controller;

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


}
