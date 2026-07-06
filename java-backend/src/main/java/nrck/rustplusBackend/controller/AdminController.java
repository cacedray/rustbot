package nrck.rustplusBackend.controller;

import nrck.rustplusBackend.service.AdminService;
import nrck.rustplusBackend.service.RustPlusService;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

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

    public AdminController(AdminService adminService, RustPlusService rustPlusService) {
        this.adminService = adminService;
        this.rustPlusService = rustPlusService;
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
