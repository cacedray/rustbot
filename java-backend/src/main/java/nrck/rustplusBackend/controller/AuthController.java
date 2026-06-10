package nrck.rustplusBackend.controller;

import nrck.rustplusBackend.JwtService;
import nrck.rustplusBackend.model.LoginRequest;
import nrck.rustplusBackend.model.LoginResponse;
import nrck.rustplusBackend.model.RegisterRequest;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.RegisterTokenRepository;
import nrck.rustplusBackend.repo.UserRepository;
import nrck.rustplusBackend.service.RegisterTokenService;
import nrck.rustplusBackend.service.RustPlusService;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.web.bind.annotation.*;

import java.util.ArrayList;
import java.util.List;

@RestController
@RequestMapping("/auth")
public class AuthController {

    private final PasswordEncoder passwordEncoder;
    private final UserDetailsService userDetailsService;
    private final JwtService jwtService;
    private final UserRepository userRepository;
    private final BotRepository botRepository;
    private final RegisterTokenService registerTokenService;
    private final RegisterTokenRepository registerTokenRepository;
    private final RustPlusService  rustPlusService;

    public AuthController(PasswordEncoder passwordEncoder, UserDetailsService userDetailsService, JwtService jwtService, UserRepository userRepository, BotRepository botRepository, RegisterTokenRepository registerTokenRepository, RegisterTokenService registerTokenService, RustPlusService rustPlusService) {
        this.passwordEncoder = passwordEncoder;
        this.userDetailsService = userDetailsService;
        this.jwtService = jwtService;
        this.userRepository = userRepository;
        this.botRepository = botRepository;
        this.registerTokenService = registerTokenService;
        this.registerTokenRepository = registerTokenRepository;
        this.rustPlusService = rustPlusService;
    }

    @PostMapping("/register")
    public ResponseEntity<?> register(@RequestBody RegisterRequest request) throws Exception {
        if (!registerTokenService.validateToken(request.getOneTimeToken())) {
            return new ResponseEntity<>(HttpStatus.UNAUTHORIZED);
        }
        if (userRepository.existsByUsername(request.getUsername())) {
            return ResponseEntity.badRequest().body("Username already in use");
        }

        User user = new User();
        user.setUsername(request.getUsername());
        user.setPassword(passwordEncoder.encode(request.getPassword()));
        user.setSharedBots(new ArrayList<>());
        user.setGrantedAuthorities(new ArrayList<>());

        userRepository.save(user);
        return ResponseEntity.ok("User registered successfully");
    }

    //TODO: DEV TEMP FOR DEVELOOPMENT
    @PostMapping("/admin")
    public ResponseEntity<?> admin(@RequestBody LoginRequest request) {
        User user = new User();
        user.setUsername(request.getUsername());
        user.setPassword(passwordEncoder.encode(request.getPassword()));
        user.setSharedBots(new ArrayList<>());
        user.setGrantedAuthorities(new ArrayList<>());

        userRepository.save(user);
        return ResponseEntity.ok("User registered successfully");
    }

    @PostMapping("/login")
    public ResponseEntity<LoginResponse> login(@RequestBody LoginRequest request) {
        System.out.println("ARE WE GETTING HERE?");
        System.out.println(request.getUsername());
        System.out.println(request.getPassword());
        UserDetails user = userDetailsService.loadUserByUsername(request.getUsername());

        if (passwordEncoder.matches(request.getPassword(), user.getPassword())) {
            String jwt = jwtService.generateToken(user);
            return rustPlusService.loginResponse(jwt, request.getUsername());
        } else {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
        }
    }

    @GetMapping("/setup")
    public ResponseEntity<String> setup() {
        botRepository.deleteAll();
        userRepository.deleteAll();
        registerTokenRepository.deleteAll();

        User user = new User();
        user.setUsername("admin");
        user.setPassword(passwordEncoder.encode("2231Admin"));
        user.setSharedBots(new ArrayList<>());
        List<GrantedAuthority>  grantedAuthorities = new ArrayList<>();
        grantedAuthorities.add(new SimpleGrantedAuthority("generateRegistrationToken"));
        grantedAuthorities.add(new SimpleGrantedAuthority("addAuthorities"));
        user.setGrantedAuthorities(grantedAuthorities);
        userRepository.save(user);

        return ResponseEntity.ok("setup finished");
    }

}
