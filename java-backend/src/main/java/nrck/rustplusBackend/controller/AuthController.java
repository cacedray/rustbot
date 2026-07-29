package nrck.rustplusBackend.controller;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import nrck.rustplusBackend.JwtService;
import nrck.rustplusBackend.ReservedUsernames;
import nrck.rustplusBackend.alert.Alert;
import nrck.rustplusBackend.observability.ClientIp;
import nrck.rustplusBackend.observability.EventLog;
import nrck.rustplusBackend.model.LoginRequest;
import nrck.rustplusBackend.model.LoginResponse;
import nrck.rustplusBackend.model.RegisterRequest;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.UserRepository;
import nrck.rustplusBackend.service.LoginAttemptService;
import nrck.rustplusBackend.service.RegisterTokenService;
import nrck.rustplusBackend.service.RustPlusService;
import nrck.rustplusBackend.service.SessionService;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.core.userdetails.UsernameNotFoundException;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.web.bind.annotation.*;

import java.util.ArrayList;
import java.util.Map;

@RestController
@RequestMapping("/auth")
public class AuthController {

    private final PasswordEncoder passwordEncoder;
    private final UserDetailsService userDetailsService;
    private final JwtService jwtService;
    private final UserRepository userRepository;
    private final RegisterTokenService registerTokenService;
    private final RustPlusService rustPlusService;
    private final LoginAttemptService loginAttemptService;
    private final SessionService sessionService;
    private final EventLog events;

    public AuthController(PasswordEncoder passwordEncoder, UserDetailsService userDetailsService, JwtService jwtService, UserRepository userRepository, RegisterTokenService registerTokenService, RustPlusService rustPlusService, LoginAttemptService loginAttemptService, SessionService sessionService, EventLog events) {
        this.sessionService = sessionService;
        this.events = events;
        this.passwordEncoder = passwordEncoder;
        this.userDetailsService = userDetailsService;
        this.jwtService = jwtService;
        this.userRepository = userRepository;
        this.registerTokenService = registerTokenService;
        this.rustPlusService = rustPlusService;
        this.loginAttemptService = loginAttemptService;
    }

    @PostMapping("/register")
    public ResponseEntity<?> register(@Valid @RequestBody RegisterRequest request,
                                      HttpServletRequest http) throws Exception {
        String ip = ClientIp.of(http);
        if (!registerTokenService.isValid(request.getOneTimeToken())) {
            // Worth a line even though it is usually a typo: while registration is
            // invite-gated, a run of these from one address is somebody guessing
            // invite codes, and that is the only signal that would show it.
            events.event("auth.register.rejected")
                    .with("reason", "invalid_invite")
                    .with("user", request.getUsername())
                    .with("ip", ip)
                    .warn();
            return new ResponseEntity<>(HttpStatus.UNAUTHORIZED);
        }
        // Checked before the taken-username check so a reserved name reads as
        // reserved rather than as "someone got there first".
        if (ReservedUsernames.isReserved(request.getUsername())) {
            return ResponseEntity.badRequest().body("That username is reserved. Please pick another.");
        }
        if (userRepository.existsByUsername(request.getUsername())) {
            return ResponseEntity.badRequest().body("Username already in use");
        }

        User user = new User();
        user.setUsername(request.getUsername());
        user.setPassword(passwordEncoder.encode(request.getPassword()));
        user.setGrantedAuthorities(new ArrayList<>());

        try {
            userRepository.save(user);
        } catch (DuplicateKeyException e) {
            // The unique index on username caught what the existsByUsername check
            // above cannot: two simultaneous registrations of the same name. The
            // loser gets the same answer as if it had simply been taken first —
            // and crucially the invite code is NOT spent, so they can retry.
            return ResponseEntity.badRequest().body("Username already in use");
        }
        // Spend the code only now that the account exists — see isValid.
        registerTokenService.markUsed(request.getOneTimeToken());
        events.event("auth.register.ok")
                .with("user", user.getUsername())
                .with("ip", ip)
                .with("method", "password")
                .info();
        return ResponseEntity.ok("User registered successfully");
    }

    /**
     * Note on what is logged here. The response to the caller stays deliberately
     * identical for "no such user", "wrong password" and "account disabled" — an
     * endpoint that distinguishes them is an account-enumeration oracle. The LOG
     * distinguishes all three, because the log is not the attacker's to read and
     * "which of these is happening" is the first thing anyone investigating needs
     * to know. Never the submitted password, obviously, and not even its length.
     */
    @PostMapping("/login")
    public ResponseEntity<LoginResponse> login(@Valid @RequestBody LoginRequest request,
                                               HttpServletRequest http) {
        String ip = ClientIp.of(http);

        // Per-account lockout, checked before we look at the password at all.
        // The IP limiter in front of this can be diluted by an attacker with many
        // source addresses; a counter on the account under attack cannot.
        if (loginAttemptService.isLocked(request.getUsername())) {
            events.event("auth.login.locked")
                    .with("user", request.getUsername())
                    .with("ip", ip)
                    .warn();
            return ResponseEntity.status(HttpStatus.TOO_MANY_REQUESTS)
                    .header("Retry-After", String.valueOf(loginAttemptService.retryAfterSeconds(request.getUsername())))
                    .build();
        }

        UserDetails user;
        try {
            user = userDetailsService.loadUserByUsername(request.getUsername());
        } catch (UsernameNotFoundException e) {
            // Same response as a wrong password, so we don't reveal which usernames
            // exist — and counted the same way, so an unknown name is not a cheaper
            // thing to spray than a real one.
            loginAttemptService.recordFailure(request.getUsername());
            events.event("auth.login.failed")
                    .with("user", request.getUsername())
                    .with("ip", ip)
                    .with("reason", "no_such_user")
                    .warn();
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
        }

        if (passwordEncoder.matches(request.getPassword(), user.getPassword())) {
            // A disabled account gets the same 401 as a wrong password: telling a
            // banned user they are banned only tells them to make a new account.
            if (!user.isEnabled()) {
                events.event("auth.login.failed")
                        .with("user", user.getUsername())
                        .with("ip", ip)
                        .with("reason", "account_disabled")
                        .warn();
                return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
            }
            loginAttemptService.recordSuccess(request.getUsername());
            events.event("auth.login.ok")
                    .with("user", user.getUsername())
                    .with("ip", ip)
                    .with("method", "password")
                    .info();
            String jwt = jwtService.generateToken(user);
            return rustPlusService.loginResponse(jwt, request.getUsername());
        }
        loginAttemptService.recordFailure(request.getUsername());
        events.event("auth.login.failed")
                .with("user", request.getUsername())
                .with("ip", ip)
                .with("reason", "bad_password")
                .warn();
        return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
    }

    /**
     * Hydrate a session from a bare token: the same payload /auth/login answers
     * with, for a client that HAS a valid JWT but nothing else. The Steam
     * callback delivers exactly that (a token in the URL fragment), and the SPA
     * calls this to get its username/bots/permissions.
     */
    @GetMapping("/me")
    public ResponseEntity<LoginResponse> me(Authentication authentication,
                                            @RequestHeader(value = "Authorization", required = false) String authHeader) {
        if (authentication == null || authHeader == null || !authHeader.startsWith("Bearer ")) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
        }
        // Echo the token back as the session token — it already passed the filter.
        return rustPlusService.loginResponse(authHeader.substring(7), authentication.getName());
    }

    /**
     * Slide the session forward: mint a fresh 24h token for the caller's already
     * valid one. Answers the same payload as /auth/login, so the SPA can adopt
     * the whole thing (bots and permissions come back fresh too).
     *
     * <p>Why this exists: tokens are fixed 24h with no refresh-token rotation,
     * so a user who did not happen to open the dashboard within one day was
     * logged out — including through Steam, where "log in again" is a full
     * OpenID round trip. Calling this whenever the app loads turns that into a
     * rolling window: use it at least once a day and you stay signed in.
     *
     * <p>What it deliberately does NOT do is bypass revocation. It runs behind
     * {@code JwtAuthFilter}, so the presented token has already been checked for
     * signature, expiry, account-enabled and token VERSION — a revoked or
     * disabled account cannot refresh its way back in, and the new token carries
     * the account's current version, not the old one's.
     */
    @PostMapping("/refresh")
    public ResponseEntity<LoginResponse> refresh(Authentication authentication) {
        if (authentication == null) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
        }
        UserDetails user;
        try {
            user = userDetailsService.loadUserByUsername(authentication.getName());
        } catch (UsernameNotFoundException e) {
            // The account was deleted while the tab was open.
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
        }
        if (!user.isEnabled()) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
        }
        return rustPlusService.loginResponse(jwtService.generateToken(user), user.getUsername());
    }

    /**
     * The caller's CURRENT authorities, and nothing else.
     *
     * <p>The SPA caches its permission list in localStorage from whatever the
     * login answered with, so an authority granted while somebody was signed in
     * stayed invisible to them until their token happened to roll — up to a full
     * day — and a revoked one kept offering controls the backend was already
     * refusing. This is the cheap re-read that fixes both ends: {@code
     * JwtAuthFilter} has already loaded the account for this request, so
     * answering costs no database work at all.
     *
     * <p>Cosmetic, deliberately. Nothing is ever enforced from this list — every
     * request re-reads the account's real authorities from Mongo.
     */
    @GetMapping("/permissions")
    public ResponseEntity<Map<String, Object>> permissions(Authentication authentication) {
        if (authentication == null) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
        }
        return ResponseEntity.ok(Map.of(
                "username", authentication.getName(),
                "permissions", authentication.getAuthorities().stream()
                        .map(GrantedAuthority::getAuthority).toList()));
    }

    /**
     * Sign out of every device. Bumps the account's token version, so the token
     * in this browser AND any copy of it elsewhere stops working immediately —
     * which is the point: the reason to end a session is usually not knowing
     * where the token got to.
     */
    @PostMapping("/logout")
    public ResponseEntity<String> logout(Authentication authentication) {
        if (authentication == null) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
        }
        return sessionService.revokeSessions(authentication.getName());
    }

}
