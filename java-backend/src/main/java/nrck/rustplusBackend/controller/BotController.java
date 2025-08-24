package nrck.rustplusBackend.controller;

import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/bots")
public class BotController {

    @GetMapping("/me")
    public ResponseEntity<?> me(Authentication authentication) {
        // Authentication is automatically injected by Spring Security
        return ResponseEntity.ok("You are logged in as: " + authentication.getName());
    }

}
