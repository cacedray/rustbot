package nrck.rustplusBackend.controller;

import nrck.rustplusBackend.JwtService;
import nrck.rustplusBackend.model.LoginRequest;
import nrck.rustplusBackend.model.LoginResponse;
import nrck.rustplusBackend.model.RegisterRequest;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.UserRepository;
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

    public AuthController(PasswordEncoder passwordEncoder, UserDetailsService userDetailsService, JwtService jwtService, UserRepository userRepository, RegisterTokenService registerTokenService, RustPlusService rustPlusService) {
        this.passwordEncoder = passwordEncoder;
        this.userDetailsService = userDetailsService;
        this.jwtService = jwtService;
        this.userRepository = userRepository;
        this.registerTokenService = registerTokenService;
        this.rustPlusService = rustPlusService;
    }

    @PostMapping("/register")
    public ResponseEntity<?> register(@RequestBody RegisterRequest request) throws Exception {
        if (!registerTokenService.isValid(request.getOneTimeToken())) {
            return new ResponseEntity<>(HttpStatus.UNAUTHORIZED);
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
    public ResponseEntity<LoginResponse> login(@RequestBody LoginRequest request) {
        UserDetails user;
        try {
            user = userDetailsService.loadUserByUsername(request.getUsername());
        } catch (UsernameNotFoundException e) {
            // Same response as a wrong password, so we don't reveal which usernames exist.
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
        }

        if (passwordEncoder.matches(request.getPassword(), user.getPassword())) {
            String jwt = jwtService.generateToken(user);
            return rustPlusService.loginResponse(jwt, request.getUsername());
        }
        return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
    }

}
