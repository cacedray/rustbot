package nrck.rustplusBackend.controller;

import nrck.rustplusBackend.model.ChatLog;
import nrck.rustplusBackend.service.AdminService;
import nrck.rustplusBackend.service.ChatLogService;
import nrck.rustplusBackend.service.RustPlusService;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

import java.util.List;
import java.util.Map;

/**
 * Admin panel API. Every route here is gated to the "admin" authority in
 * SecurityConfig (granted via ADMIN_USERS / StartupBootstrap).
 */
@RestController
@RequestMapping("/admin")
public class AdminController {

    private final AdminService adminService;
    private final RustPlusService rustPlusService;
    private final ChatLogService chatLogService;

    public AdminController(AdminService adminService, RustPlusService rustPlusService, ChatLogService chatLogService) {
        this.adminService = adminService;
        this.rustPlusService = rustPlusService;
        this.chatLogService = chatLogService;
    }

    @GetMapping("/overview")
    public ResponseEntity<Map<String, Object>> overview() {
        return adminService.overview();
    }

    @GetMapping("/runtime")
    public ResponseEntity<String> runtime() {
        return adminService.runtimeStats();
    }

    @GetMapping("/bm")
    public ResponseEntity<String> bm() {
        return adminService.bmStats();
    }

    // Live team roster from the node-bot's team poll (null while down/pending).
    @GetMapping("/bots/{botId}/team")
    public ResponseEntity<String> botTeam(@PathVariable String botId) {
        return adminService.botTeam(botId);
    }

    // A bot's chat transcript, newest first. `before` (epoch millis) pages
    // backwards for the "Load older" button.
    @GetMapping("/bots/{botId}/chat")
    public ResponseEntity<List<ChatLog>> botChat(@PathVariable String botId,
                                                 @RequestParam(required = false) Integer limit,
                                                 @RequestParam(required = false) Long before) {
        return chatLogService.recent(botId, limit, before);
    }

    // Kill switch / restart for ANY bot: RustPlusService's access check passes
    // for holders of the admin authority.
    @PostMapping("/bots/{botId}/start")
    public ResponseEntity<?> startBot(Authentication authentication, @PathVariable String botId) {
        return rustPlusService.startBot(authentication, botId);
    }

    @PostMapping("/bots/{botId}/stop")
    public ResponseEntity<?> stopBot(Authentication authentication, @PathVariable String botId) {
        return rustPlusService.stopBot(authentication, botId);
    }
}
