package nrck.rustplusBackend.controller;

import nrck.rustplusBackend.model.RustPlusCredentials;
import nrck.rustplusBackend.observability.EventLog;
import nrck.rustplusBackend.model.RustPlusCredentialsStatus;
import nrck.rustplusBackend.model.RustPlusLinkRequest;
import nrck.rustplusBackend.service.AccountDeletionService;
import nrck.rustplusBackend.service.UserService;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/user")
public class UserController {

    private final UserService userService;
    private final AccountDeletionService accountDeletionService;
    private final EventLog events;

    public UserController(UserService userService, AccountDeletionService accountDeletionService,
                          EventLog events) {
        this.userService = userService;
        this.accountDeletionService = accountDeletionService;
        this.events = events;
    }

    /**
     * Mint a one-time invite code.
     *
     * @param subject who the code is being minted FOR, when the caller knows.
     *                Optional and free-form. It exists because the community
     *                Discord bot mints on somebody else's behalf: it
     *                authenticates as the shared service account, so {@code actor}
     *                alone would record every approved beta request as the same
     *                anonymous machine. {@link EventLog} sanitises it, so a
     *                Discord display name cannot forge a log line.
     */
    @GetMapping("/genToken")
    public ResponseEntity<String> genToken(Authentication authentication,
                                           @RequestParam(name = "for", required = false) String subject) {
        ResponseEntity<String> response = userService.generateRegistrationToken(authentication);
        // An invite code IS the registration gate while sign-ups are closed, so who
        // minted one and when is the audit trail for "where did this account come
        // from". The code itself is deliberately not logged - it is a credential,
        // and this whole pass has been about keeping those out of the log.
        if (response.getStatusCode().is2xxSuccessful()) {
            EventLog.Event event = events.event("invite.minted").with("actor", authentication.getName());
            if (subject != null && !subject.isBlank()) event.with("subject", subject);
            event.info();
        }
        return response;
    }

    // POST /user/addAuthority is gone. It let any holder of the "addAuthorities"
    // permission grant THEMSELVES any authority, including "admin", against no
    // allowlist and with no target parameter — a one-request path from operator
    // to full admin. Nothing in the SPA or node-bot ever called it. Authorities
    // are granted by the deployment instead: ADMIN_USERS in the environment,
    // applied idempotently by StartupBootstrap, so becoming an admin needs access
    // to the server rather than an API call.

    /**
     * Erase your own account and everything hanging off it. Required for a public
     * service holding Steam ids, chat transcripts and live push credentials —
     * before this there was no deletion path anywhere, not even for an admin.
     *
     * <p>Irreversible, hence DELETE on an explicit /me rather than a POST that
     * could be triggered by accident.
     */
    @DeleteMapping("/me")
    public ResponseEntity<String> deleteOwnAccount(Authentication authentication) {
        String username = authentication.getName();
        return accountDeletionService.deleteAccount(username, username);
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

    // Linked-state only. This used to hand the browser the full credentials
    // document, Rust+ auth token included — see RustPlusCredentialsStatus.
    @GetMapping("/getCred")
    public ResponseEntity<RustPlusCredentialsStatus> getRustPlusCred(Authentication authentication) {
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
