package nrck.rustplusBackend.controller;

import nrck.rustplusBackend.alert.AlertRouter;
import nrck.rustplusBackend.model.ChatLog;
import nrck.rustplusBackend.observability.EventLog;
import nrck.rustplusBackend.service.AccountDeletionService;
import nrck.rustplusBackend.service.AdminService;
import nrck.rustplusBackend.service.AuthorityService;
import nrck.rustplusBackend.service.ChatLogService;
import nrck.rustplusBackend.service.ConsoleService;
import nrck.rustplusBackend.service.RelayGateService;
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
    private final AuthorityService authorityService;
    private final EventLog events;
    private final AlertRouter alertRouter;
    private final RelayGateService relayGate;

    public AdminController(AdminService adminService, RustPlusService rustPlusService, ChatLogService chatLogService,
                           SessionService sessionService, AccountDeletionService accountDeletionService,
                           ConsoleService consoleService, AuthorityService authorityService,
                           EventLog events, AlertRouter alertRouter, RelayGateService relayGate) {
        this.relayGate = relayGate;
        this.events = events;
        this.alertRouter = alertRouter;
        this.authorityService = authorityService;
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
    //
    // `routine=true` on the web source restores the raw firehose. It defaults to
    // false because nearly every line nginx writes is a successful asset fetch or
    // the admin panel's own 10s poll, and a console that shows those is a console
    // nobody reads. Filtering happens on the way OUT, never on the way in: what
    // nginx records is unchanged and complete.
    @GetMapping("/console/{source}")
    public ResponseEntity<?> console(@PathVariable String source,
                                     @RequestParam(required = false) Integer lines,
                                     @RequestParam(required = false, defaultValue = "false") boolean routine) {
        return consoleService.console(source, lines, routine);
    }

    // Who visited, what they clicked, and how many never tried to sign in.
    // Reads the JSONL day files the public collector writes; see VisitLog.
    @GetMapping("/analytics/summary")
    public ResponseEntity<Map<String, Object>> analyticsSummary(
            @RequestParam(required = false, defaultValue = "7") int days) {
        return ResponseEntity.ok(adminService.visitorSummary(days));
    }

    // Live team roster from the node-bot's team poll (null while down/pending).
    @GetMapping("/bots/{botId}/team")
    public ResponseEntity<String> botTeam(@PathVariable String botId) {
        return adminService.botTeam(botId);
    }

    // Paired devices from the node-bot's lazy device scan (null while down;
    // devices:null while no scan has landed yet — the read kicks one).
    @GetMapping("/bots/{botId}/devices")
    public ResponseEntity<String> botDevices(@PathVariable String botId) {
        return adminService.botDevices(botId);
    }

    // Backend uptime + a Mongo ping/dbStats — the overview health cards' two
    // facts that only this process can answer.
    @GetMapping("/health")
    public ResponseEntity<Map<String, Object>> health() {
        return adminService.health();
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
        events.event("admin.bot.start")
                .with("actor", authentication.getName()).with("botId", botId).info();
        return rustPlusService.startBot(authentication, botId);
    }

    @PostMapping("/bots/{botId}/stop")
    public ResponseEntity<?> stopBot(Authentication authentication, @PathVariable String botId) {
        events.event("admin.bot.stop")
                .with("actor", authentication.getName()).with("botId", botId).info();
        return rustPlusService.stopBot(authentication, botId);
    }

    // Restart = stop then start, orchestrated here so the panel has one button
    // and one audit row. The stop leg is best-effort: restarting an
    // already-stopped bot is just a start, and a stop refusal that would also
    // refuse the start reappears on the start leg's answer anyway.
    @PostMapping("/bots/{botId}/restart")
    public ResponseEntity<?> restartBot(Authentication authentication, @PathVariable String botId) {
        events.event("admin.bot.restart")
                .with("actor", authentication.getName()).with("botId", botId).info();
        try {
            rustPlusService.stopBot(authentication, botId);
        } catch (Exception e) {
            // fall through to the start — a dead node-bot fails that leg too,
            // with the answer the caller actually gets to see
        }
        return rustPlusService.startBot(authentication, botId);
    }

    // Incident response for a stolen or leaked token: bumps the account's token
    // version, so every JWT already issued for it stops working on next use.
    @PostMapping("/users/{username}/revokeSessions")
    public ResponseEntity<String> revokeSessions(Authentication authentication,
                                                 @PathVariable String username) {
        events.event("admin.sessions.revoked")
                .with("actor", authentication.getName()).with("target", username).warn();
        return sessionService.revokeSessions(username);
    }

    // Ban / unban. Disabling also revokes, so it bites immediately rather than
    // when the user's current token happens to expire.
    @PostMapping("/users/{username}/enabled")
    public ResponseEntity<String> setEnabled(Authentication authentication,
                                             @PathVariable String username, @RequestParam boolean value) {
        events.event("admin.user.enabled")
                .with("actor", authentication.getName())
                .with("target", username)
                .with("value", value)
                .warn();
        return sessionService.setEnabled(username, value);
    }

    /**
     * Grant or revoke one authority on another account — the supported way to
     * make somebody an admin without editing the environment and restarting
     * (or editing Mongo by hand, which is what this replaces and which no
     * backup restore preserves).
     *
     * <p>Reaching this route only proves the caller is an admin. The check that
     * matters — the OWNER tier — is inside {@link AuthorityService}, along with
     * the allowlist of what may be granted; see there for why admin deliberately
     * does not imply the right to create more admins.
     *
     * <p>The audit event is emitted by the service, which is the only place that
     * knows whether anything actually changed.
     */
    @PostMapping("/users/{username}/authorities")
    public ResponseEntity<String> setAuthority(Authentication authentication,
                                               @PathVariable String username,
                                               @RequestParam String authority,
                                               @RequestParam boolean value) {
        return authorityService.setAuthority(authentication, username, authority, value);
    }

    // Erasure on someone's behalf — a data-deletion request that arrives by email
    // rather than through the dashboard. Refuses the platform's own reserved
    // accounts. Same cascade as /user/me.
    @DeleteMapping("/users/{username}")
    public ResponseEntity<String> deleteAccount(Authentication authentication, @PathVariable String username) {
        // Logged BEFORE the cascade runs. Deletion is irreversible and touches
        // several collections; if it dies half way the log still says who asked
        // for what, which is the only way to reconstruct the intent afterwards.
        events.event("admin.user.deleted")
                .with("actor", authentication.getName()).with("target", username).warn();
        return accountDeletionService.deleteAccount(username, authentication.getName());
    }

    /**
     * What alerting would do right now: which sinks are live, what is currently
     * firing, and the recent history.
     *
     * <p>This is the honest answer to "where do the alerts go" while no external
     * destination is configured — they go here, and to the log. It is a pull, not
     * a push, so it does not replace a real channel; it does mean the alerts are
     * not write-only in the meantime.
     */
    @GetMapping("/alerts")
    public ResponseEntity<Map<String, Object>> alerts() {
        return ResponseEntity.ok(Map.of(
                "status", alertRouter.status(),
                "active", alertRouter.active(),
                "recent", alertRouter.history()));
    }

    /**
     * The Rust+ relay gate (dead switch, docs/rustplus-relay.md section 4): the
     * stored record {@code {tripped, reason, since, events}} plus node-bot's live
     * snapshot under {@code node} (null when node-bot does not answer).
     */
    @GetMapping("/relayGate")
    public ResponseEntity<Map<String, Object>> relayGate() {
        return ResponseEntity.ok(relayGate.adminView());
    }

    // Manual only, by design: nothing re-arms the gate on a timer. Clears the
    // record, then node-bot's gate; resolves relay.gate-tripped on success.
    @PostMapping("/relayGate/rearm")
    public ResponseEntity<Map<String, Object>> relayGateRearm(Authentication authentication) {
        events.event("admin.relayGate.rearm")
                .with("actor", authentication.getName()).warn();
        return relayGate.rearm(authentication.getName());
    }

    // Trip it by hand, to test the switch end to end. Body {reason} optional.
    @PostMapping("/relayGate/trip")
    public ResponseEntity<Map<String, Object>> relayGateTrip(Authentication authentication,
                                                            @RequestBody(required = false) Map<String, Object> body) {
        Object reason = body == null ? null : body.get("reason");
        events.event("admin.relayGate.trip")
                .with("actor", authentication.getName()).warn();
        return relayGate.adminTrip(reason == null ? null : String.valueOf(reason), authentication.getName());
    }
}
