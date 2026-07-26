package nrck.rustplusBackend.controller;

import nrck.rustplusBackend.model.ChatLog;
import nrck.rustplusBackend.service.AccountDeletionService;
import nrck.rustplusBackend.service.AdminService;
import nrck.rustplusBackend.service.ChatLogService;
import nrck.rustplusBackend.service.ConsoleService;
import nrck.rustplusBackend.service.RustPlusService;
import nrck.rustplusBackend.service.SessionService;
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
    private final SessionService sessionService;
    private final AccountDeletionService accountDeletionService;
    private final ConsoleService consoleService;

    public AdminController(AdminService adminService, RustPlusService rustPlusService, ChatLogService chatLogService,
                           SessionService sessionService, AccountDeletionService accountDeletionService,
                           ConsoleService consoleService) {
        this.adminService = adminService;
        this.rustPlusService = rustPlusService;
        this.chatLogService = chatLogService;
        this.sessionService = sessionService;
        this.accountDeletionService = accountDeletionService;
        this.consoleService = consoleService;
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

    // Live console tail of one service: backend (this process's own log ring),
    // node (proxied from node-bot's control surface) or web (nginx logs tailed
    // from the shared web_logs volume).
    @GetMapping("/console/{source}")
    public ResponseEntity<?> console(@PathVariable String source,
                                     @RequestParam(required = false) Integer lines) {
        return consoleService.console(source, lines);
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

    // Incident response for a stolen or leaked token: bumps the account's token
    // version, so every JWT already issued for it stops working on next use.
    @PostMapping("/users/{username}/revokeSessions")
    public ResponseEntity<String> revokeSessions(@PathVariable String username) {
        return sessionService.revokeSessions(username);
    }

    // Ban / unban. Disabling also revokes, so it bites immediately rather than
    // when the user's current token happens to expire.
    @PostMapping("/users/{username}/enabled")
    public ResponseEntity<String> setEnabled(@PathVariable String username, @RequestParam boolean value) {
        return sessionService.setEnabled(username, value);
    }

    // Erasure on someone's behalf — a data-deletion request that arrives by email
    // rather than through the dashboard. Refuses the platform's own reserved
    // accounts. Same cascade as /user/me.
    @DeleteMapping("/users/{username}")
    public ResponseEntity<String> deleteAccount(Authentication authentication, @PathVariable String username) {
        return accountDeletionService.deleteAccount(username, authentication.getName());
    }
}
