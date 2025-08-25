package nrck.rustplusBackend.controller;

import nrck.rustplusBackend.service.RustPlusService;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/bots")
public class BotController {

    @Autowired
    RustPlusService rustplusService;

    //TESTING ONLY
    @GetMapping("/me")
    public ResponseEntity<?> me(Authentication authentication) {
        return ResponseEntity.ok("You are logged in as: " + authentication.getName());
    }

    //TESTING ONLY
    @GetMapping("/me2")
    public ResponseEntity<?> me2(Authentication authentication) {
        return ResponseEntity.ok("You are logged in as: " + authentication.getName());
    }

    @GetMapping("/fwfewfw")
    public ResponseEntity<?> newBot(Authentication authentication) {
        return ResponseEntity.ok("You are logged in as: " + authentication.getName());
    }

}
