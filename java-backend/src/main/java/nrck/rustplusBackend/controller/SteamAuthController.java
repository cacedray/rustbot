package nrck.rustplusBackend.controller;

import io.jsonwebtoken.Claims;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import nrck.rustplusBackend.JwtService;
import nrck.rustplusBackend.observability.EventLog;
import nrck.rustplusBackend.ReservedUsernames;
import nrck.rustplusBackend.UsrDetails;
import nrck.rustplusBackend.model.LoginResponse;
import nrck.rustplusBackend.model.SteamLinkRequest;
import nrck.rustplusBackend.model.SteamRegisterRequest;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.UserRepository;
import nrck.rustplusBackend.service.LoginAttemptService;
import nrck.rustplusBackend.service.RegisterTokenService;
import nrck.rustplusBackend.service.RustPlusService;
import nrck.rustplusBackend.service.SteamAuthService;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.web.bind.annotation.*;

import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

/**
 * "Sign in through Steam" — the human login. The whole flow:
 *
 * <pre>
 * SPA --GET /auth/steam/login?o=origin--> 302 to Steam
 * Steam --redirect--> GET /auth/steam/callback?o=origin&openid.*
 *   verified + known steamId   -> 302 origin/login#steam_token=&lt;jwt&gt;
 *   verified + unknown steamId -> 302 origin/login#steam_ticket=&lt;ticket&gt;&steam_name=...
 * SPA --POST /auth/steam/register (ticket+username+invite)--> LoginResponse
 * SPA --POST /auth/steam/link (ticket+username+password)-----> LoginResponse
 * </pre>
 *
 * Registration stays INVITE-GATED (same one-time codes as password signup) —
 * Steam only proves who you are, not that you're allowed in yet. The persona
 * name is captured on every login (User.steamName) so in-game chat names can
 * be mapped to accounts. Tokens travel in the URL FRAGMENT, which never
 * reaches server logs; the SPA consumes and strips it immediately.
 */
@RestController
@RequestMapping("/auth/steam")
public class SteamAuthController {

    private static final Logger log = LoggerFactory.getLogger(SteamAuthController.class);

    static final String TICKET_PURPOSE_CLAIM = "purpose";
    static final String TICKET_PURPOSE = "steam_register";
    static final String TICKET_PERSONA_CLAIM = "sname";
    static final long TICKET_TTL_MS = 10 * 60 * 1000;

    private final SteamAuthService steamAuthService;
    private final JwtService jwtService;
    private final UserRepository userRepository;
    private final RegisterTokenService registerTokenService;
    private final RustPlusService rustPlusService;
    private final PasswordEncoder passwordEncoder;
    private final LoginAttemptService loginAttemptService;
    private final EventLog events;

    public SteamAuthController(SteamAuthService steamAuthService, JwtService jwtService,
                               UserRepository userRepository, RegisterTokenService registerTokenService,
                               RustPlusService rustPlusService, PasswordEncoder passwordEncoder,
                               LoginAttemptService loginAttemptService, EventLog events) {
        this.events = events;
        this.steamAuthService = steamAuthService;
        this.jwtService = jwtService;
        this.userRepository = userRepository;
        this.registerTokenService = registerTokenService;
        this.rustPlusService = rustPlusService;
        this.passwordEncoder = passwordEncoder;
        this.loginAttemptService = loginAttemptService;
    }

    @GetMapping("/login")
    public ResponseEntity<?> login(@RequestParam(name = "o", required = false) String origin) {
        if (!steamAuthService.isAllowedOrigin(origin)) {
            return ResponseEntity.badRequest().body("origin not allowed");
        }
        return redirect(steamAuthService.buildLoginUrl(origin));
    }

    @GetMapping("/callback")
    public ResponseEntity<?> callback(@RequestParam(name = "o", required = false) String origin,
                                      HttpServletRequest request) {
        // The origin decides where the browser (and a token) gets sent — it is
        // NEVER trusted raw. An invalid one gets a plain 400, not a redirect.
        if (!steamAuthService.isAllowedOrigin(origin)) {
            return ResponseEntity.badRequest().body("origin not allowed");
        }

        // The assertion must be one Steam issued for THIS origin's callback —
        // see SteamAuthService.verifyAssertion for why "Steam signed it" alone
        // is not an answer to "may this person have a session here".
        String steamId = steamAuthService.verifyAssertion(
                request.getParameterMap(), steamAuthService.returnToFor(origin));
        if (steamId == null) {
            return redirect(origin + "/login#steam_error=verify_failed");
        }
        String persona = steamAuthService.fetchPersonaName(steamId);

        Optional<User> existing = userRepository.findBySteamId(steamId);
        if (existing.isEmpty()) {
            // First time we see this Steam account: hand the browser a
            // short-lived proof-of-verification and let the SPA collect the
            // username + invite code. No account exists yet.
            Map<String, Object> claims = new HashMap<>();
            claims.put(TICKET_PURPOSE_CLAIM, TICKET_PURPOSE);
            if (persona != null) claims.put(TICKET_PERSONA_CLAIM, persona);
            String ticket = jwtService.generatePurposeToken(claims, steamId, TICKET_TTL_MS);
            log.info("steam login: unknown steamId {} ({}) - issuing registration ticket",
                    steamId, persona);
            return redirect(origin + "/login#steam_ticket=" + ticket
                    + "&steam_name=" + urlEncode(persona == null ? "" : persona));
        }

        User user = existing.get();
        if (!user.isEnabled()) {
            // Same policy as password login: a banned account learns nothing.
            return redirect(origin + "/login#steam_error=login_failed");
        }
        // The persona is refreshed on EVERY login — that's the "current steam
        // name" the chat mapping wants.
        if (persona != null && !persona.equals(user.getSteamName())) {
            user.setSteamName(persona);
            userRepository.save(user);
        }
        String jwt = jwtService.generateToken(UsrDetails.fromUser(user));
        log.info("steam login: {} ({}) authenticated", user.getUsername(), steamId);
        // Same event name as the password path, with method= telling them apart.
        // "when did this account last sign in" should be one query, not two.
        events.event("auth.login.ok")
                .with("user", user.getUsername())
                .with("steamId", steamId)
                .with("method", "steam")
                .info();
        return redirect(origin + "/login#steam_token=" + jwt);
    }

    @PostMapping("/register")
    public ResponseEntity<?> register(@Valid @RequestBody SteamRegisterRequest request) throws Exception {
        Claims ticket = validTicket(request.getTicket());
        if (ticket == null) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .body("Steam sign-in expired - start again.");
        }
        // Claim the invite BEFORE anything else, and give it back if no account
        // comes of it. Validating here and spending at the bottom meant N
        // concurrent requests with one code all passed the check before any of
        // them reached the write — one invite, N accounts, and invites are the
        // whole access control for the beta. See RegisterTokenService.claim.
        if (!registerTokenService.claim(request.getOneTimeToken())) {
            return new ResponseEntity<>(HttpStatus.UNAUTHORIZED);
        }
        boolean accountCreated = false;
        try {
            if (ReservedUsernames.isReserved(request.getUsername())) {
                return ResponseEntity.badRequest().body("That username is reserved. Please pick another.");
            }
            if (userRepository.existsByUsername(request.getUsername())) {
                return ResponseEntity.badRequest().body("Username already in use");
            }
            String steamId = ticket.getSubject();
            if (userRepository.findBySteamId(steamId).isPresent()) {
                return ResponseEntity.badRequest().body("This Steam account already has an account here.");
            }

            User user = new User();
            user.setUsername(request.getUsername());
            // No usable password: the credential IS Steam. A random encoded value
            // (rather than null) keeps every password-comparing code path safe,
            // and matches nothing anyone can type.
            user.setPassword(passwordEncoder.encode(UUID.randomUUID().toString()));
            user.setSteamId(steamId);
            user.setSteamName(ticket.get(TICKET_PERSONA_CLAIM, String.class));
            user.setGrantedAuthorities(new ArrayList<>());
            try {
                userRepository.save(user);
            } catch (DuplicateKeyException e) {
                // Username OR steamId lost a creation race — either way no
                // account was made, so the finally block hands the code back.
                return ResponseEntity.badRequest().body("Username or Steam account already in use");
            }
            accountCreated = true;
            log.info("steam register: created {} for steamId {}", user.getUsername(), steamId);
            events.event("auth.register.ok")
                    .with("user", user.getUsername())
                    .with("steamId", steamId)
                    .with("method", "steam")
                    .info();

            String jwt = jwtService.generateToken(UsrDetails.fromUser(user));
            return rustPlusService.loginResponse(jwt, user.getUsername());
        } finally {
            if (!accountCreated) registerTokenService.release(request.getOneTimeToken());
        }
    }

    @PostMapping("/link")
    public ResponseEntity<?> link(@Valid @RequestBody SteamLinkRequest request) {
        Claims ticket = validTicket(request.getTicket());
        if (ticket == null) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
                    .body("Steam sign-in expired - start again.");
        }
        // This endpoint checks a password, so it gets the full brute-force
        // treatment the login endpoint has.
        if (loginAttemptService.isLocked(request.getUsername())) {
            return ResponseEntity.status(HttpStatus.TOO_MANY_REQUESTS)
                    .header("Retry-After",
                            String.valueOf(loginAttemptService.retryAfterSeconds(request.getUsername())))
                    .build();
        }
        Optional<User> found = userRepository.findByUsername(request.getUsername());
        if (found.isEmpty()
                || !passwordEncoder.matches(request.getPassword(), found.get().getPassword())
                || !found.get().isEnabled()) {
            loginAttemptService.recordFailure(request.getUsername());
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
        }
        loginAttemptService.recordSuccess(request.getUsername());

        User user = found.get();
        String steamId = ticket.getSubject();
        if (user.getSteamId() != null && !user.getSteamId().equals(steamId)) {
            return ResponseEntity.status(HttpStatus.CONFLICT)
                    .body("This account is already linked to a different Steam account.");
        }
        user.setSteamId(steamId);
        String persona = ticket.get(TICKET_PERSONA_CLAIM, String.class);
        if (persona != null) user.setSteamName(persona);
        try {
            userRepository.save(user);
        } catch (DuplicateKeyException e) {
            return ResponseEntity.badRequest()
                    .body("That Steam account is already linked to another user.");
        }
        log.info("steam link: {} linked steamId {}", user.getUsername(), steamId);
        // A linked Steam account becomes a second way into the account, so
        // this belongs in the audit trail next to a password change would be.
        events.event("auth.steam.linked")
                .with("user", user.getUsername())
                .with("steamId", steamId)
                .warn();

        String jwt = jwtService.generateToken(UsrDetails.fromUser(user));
        return rustPlusService.loginResponse(jwt, user.getUsername());
    }

    /** Parsed claims of a genuine, unexpired registration ticket — else null. */
    private Claims validTicket(String ticket) {
        Claims claims = jwtService.tryParseClaims(ticket);
        if (claims == null) return null;
        if (!TICKET_PURPOSE.equals(claims.get(TICKET_PURPOSE_CLAIM, String.class))) return null;
        if (claims.getSubject() == null || !claims.getSubject().matches("\\d{17}")) return null;
        return claims;
    }

    private static ResponseEntity<Void> redirect(String url) {
        return ResponseEntity.status(HttpStatus.FOUND).location(URI.create(url)).build();
    }

    private static String urlEncode(String s) {
        return URLEncoder.encode(s, StandardCharsets.UTF_8);
    }
}
