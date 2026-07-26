package nrck.rustplusBackend.controller;

import jakarta.validation.Valid;
import nrck.rustplusBackend.JwtService;
import nrck.rustplusBackend.ReservedUsernames;
import nrck.rustplusBackend.model.LoginRequest;
import nrck.rustplusBackend.model.LoginResponse;
import nrck.rustplusBackend.model.RegisterRequest;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.UserRepository;
import nrck.rustplusBackend.service.LoginAttemptService;
import nrck.rustplusBackend.service.RegisterTokenService;
import nrck.rustplusBackend.service.RustPlusService;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.core.userdetails.UsernameNotFoundException;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.web.bind.annotation.*;

import java.util.ArrayList;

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

    public AuthController(PasswordEncoder passwordEncoder, UserDetailsService userDetailsService, JwtService jwtService, UserRepository userRepository, RegisterTokenService registerTokenService, RustPlusService rustPlusService, LoginAttemptService loginAttemptService) {
        this.passwordEncoder = passwordEncoder;
        this.userDetailsService = userDetailsService;
        this.jwtService = jwtService;
        this.userRepository = userRepository;
        this.registerTokenService = registerTokenService;
        this.rustPlusService = rustPlusService;
        this.loginAttemptService = loginAttemptService;
    }

    @PostMapping("/register")
    public ResponseEntity<?> register(@Valid @RequestBody RegisterRequest request) throws Exception {
        if (!registerTokenService.isValid(request.getOneTimeToken())) {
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

        userRepository.save(user);
        // Spend the code only now that the account exists — see isValid.
        registerTokenService.markUsed(request.getOneTimeToken());
        return ResponseEntity.ok("User registered successfully");
    }

    @PostMapping("/login")
    public ResponseEntity<LoginResponse> login(@Valid @RequestBody LoginRequest request) {
        // Per-account lockout, checked before we look at the password at all.
        // The IP limiter in front of this can be diluted by an attacker with many
        // source addresses; a counter on the account under attack cannot.
        if (loginAttemptService.isLocked(request.getUsername())) {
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
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
        }

        if (passwordEncoder.matches(request.getPassword(), user.getPassword())) {
            loginAttemptService.recordSuccess(request.getUsername());
            String jwt = jwtService.generateToken(user);
            return rustPlusService.loginResponse(jwt, request.getUsername());
        }
        loginAttemptService.recordFailure(request.getUsername());
        return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
    }

}
