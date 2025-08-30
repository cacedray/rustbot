package nrck.rustplusBackend.controller;

import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.service.RustPlusService;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/bots")
public class BotController {

    private final RustPlusService rustplusService;

    public BotController(RustPlusService rustplusService) {
        this.rustplusService = rustplusService;
    }

    @GetMapping("/me")
    public ResponseEntity<?> me(Authentication authentication) {
        return ResponseEntity.ok("" + authentication.getPrincipal());
    }

    @GetMapping("/getAll")
    public ResponseEntity<?> all(Authentication authentication) {
        return rustplusService.getAll(authentication);
    }

    @PostMapping("/new")
    public ResponseEntity<?> newBot(Authentication authentication, @RequestBody RustPlusBot bot) {
        return rustplusService.createNewBot(authentication, bot);
    }

    @PostMapping("/start")
    public ResponseEntity<?> startBot(Authentication authentication, @RequestParam String botId) {
        return rustplusService.startBot(authentication, botId);
    }

    @PostMapping("/stop")
    public ResponseEntity<?> stopBot(Authentication authentication, @RequestParam String botId) {
        return rustplusService.stopBot(authentication, botId);
    }

    @PostMapping("/delete")
    public ResponseEntity<?> deleteBot(Authentication authentication, @RequestParam String botId) {
        return rustplusService.deleteBot(authentication, botId);
    }

    @PostMapping("/addUser")
    public ResponseEntity<?> addUserToBot(
            Authentication authentication,
            @RequestParam String botId,
            @RequestParam String userId
    ) {
        return rustplusService.addUserToBot(authentication, botId, userId);
    }

    @PostMapping("removeUser")
    public ResponseEntity<?> deleteUserFromBot(
            Authentication authentication,
            @RequestParam String botId,
            @RequestParam String userId
    ) {
        return rustplusService.removeUserFromBot(authentication, botId, userId);
    }

}
