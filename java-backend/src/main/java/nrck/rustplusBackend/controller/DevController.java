package nrck.rustplusBackend.controller;

import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.RegisterTokenRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.bson.types.ObjectId;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.ArrayList;
import java.util.List;

/**
 * Development/bootstrap-only endpoints. These create privileged accounts with known
 * passwords and can wipe data, so they are disabled by default and only registered as
 * beans when {@code app.dev-endpoints=true} (set DEV_ENDPOINTS=true locally). In a normal
 * deployment they simply do not exist.
 */
@RestController
@RequestMapping("/dev")
@ConditionalOnProperty(name = "app.dev-endpoints", havingValue = "true")
public class DevController {

    private final UserRepository userRepository;
    private final BotRepository botRepository;
    private final RegisterTokenRepository registerTokenRepository;
    private final PasswordEncoder passwordEncoder;

    public DevController(UserRepository userRepository, BotRepository botRepository, RegisterTokenRepository registerTokenRepository, PasswordEncoder passwordEncoder) {
        this.userRepository = userRepository;
        this.botRepository = botRepository;
        this.registerTokenRepository = registerTokenRepository;
        this.passwordEncoder = passwordEncoder;
    }

    // Nils' real Steam identity, so the seeded test admin can use the Steam
    // login immediately instead of needing the link flow first.
    private static final String NILS_STEAM_ID = "76561198000000777";

    /** Seeds a test admin "Nils" with a mock bot (idempotent). */
    @GetMapping("/seedNils")
    public ResponseEntity<String> seedNils() {
        var existing = userRepository.findByUsername("Nils");
        if (existing.isPresent()) {
            // Backfill for a DB seeded before Steam login existed.
            User nils = existing.get();
            if (nils.getSteamId() == null) {
                nils.setSteamId(NILS_STEAM_ID);
                userRepository.save(nils);
                return ResponseEntity.ok("Nils already exists - backfilled steamId");
            }
            return ResponseEntity.ok("Nils already exists");
        }

        User user = new User();
        user.setUsername("Nils");
        user.setSteamId(NILS_STEAM_ID);
        user.setPassword(passwordEncoder.encode("2231"));
        List<GrantedAuthority> grantedAuthorities = new ArrayList<>();
        grantedAuthorities.add(new SimpleGrantedAuthority("generateRegistrationToken"));
        grantedAuthorities.add(new SimpleGrantedAuthority("addAuthorities"));
        grantedAuthorities.add(new SimpleGrantedAuthority("admin"));
        user.setGrantedAuthorities(grantedAuthorities);
        userRepository.save(user);

        RustPlusBot bot = new RustPlusBot();
        bot.setId(new ObjectId().toString());
        bot.setName("Mock Rust Server");
        bot.setIp("127.0.0.1");
        bot.setPort("28015");
        bot.setSteam("0");
        bot.setToken("0");
        bot.setAllowedUsers(new ArrayList<>());
        bot.setOwnerId(user.getId());
        bot.setOwnerName("Nils");
        botRepository.save(bot);

        return ResponseEntity.ok("Seeded user 'Nils' with a mock bot");
    }

    /** Resets the database and creates a fresh admin account. */
    @GetMapping("/setup")
    public ResponseEntity<String> setup() {
        botRepository.deleteAll();
        userRepository.deleteAll();
        registerTokenRepository.deleteAll();

        User user = new User();
        user.setUsername("admin");
        user.setPassword(passwordEncoder.encode("2231Admin"));
        List<GrantedAuthority> grantedAuthorities = new ArrayList<>();
        grantedAuthorities.add(new SimpleGrantedAuthority("generateRegistrationToken"));
        grantedAuthorities.add(new SimpleGrantedAuthority("addAuthorities"));
        user.setGrantedAuthorities(grantedAuthorities);
        userRepository.save(user);

        return ResponseEntity.ok("setup finished");
    }
}
