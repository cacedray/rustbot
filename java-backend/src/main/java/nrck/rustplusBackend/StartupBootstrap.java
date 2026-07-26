package nrck.rustplusBackend;

import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.UserRepository;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Component;

import java.util.ArrayList;

/**
 * Env-driven, idempotent bootstrap so a fresh database becomes usable without
 * manual mongo edits (dev endpoints stay off in prod):
 *
 * <ul>
 *   <li>{@code SERVICE_ACCOUNT_PASSWORD} — ensures the {@code server} service
 *       account the node-bot logs in with exists. Only creates; never overwrites
 *       an existing user's password.</li>
 *   <li>{@code ADMIN_USERS} — comma-separated usernames that get the
 *       {@code admin} authority (grants only; never revokes). Users that don't
 *       exist yet are skipped and picked up on a later restart.</li>
 * </ul>
 */
@Component
public class StartupBootstrap implements ApplicationRunner {

    public static final String ADMIN_AUTHORITY = "admin";
    // Public because it is a reserved name (see ReservedUsernames) — this account
    // bypasses every per-bot access check, so nobody else may ever hold it.
    public static final String SERVICE_ACCOUNT_USERNAME = "server";

    private final UserRepository userRepository;
    private final PasswordEncoder passwordEncoder;

    @Value("${service-account.password:}")
    private String serviceAccountPassword;

    @Value("${admin.users:}")
    private String adminUsers;

    public StartupBootstrap(UserRepository userRepository, PasswordEncoder passwordEncoder) {
        this.userRepository = userRepository;
        this.passwordEncoder = passwordEncoder;
    }

    @Override
    public void run(ApplicationArguments args) {
        ensureServiceAccount();
        ensureAdmins();
    }

    private void ensureServiceAccount() {
        if (serviceAccountPassword == null || serviceAccountPassword.isBlank()) return;
        if (userRepository.existsByUsername(SERVICE_ACCOUNT_USERNAME)) return;

        User user = new User();
        user.setUsername(SERVICE_ACCOUNT_USERNAME);
        user.setPassword(passwordEncoder.encode(serviceAccountPassword));
        user.setGrantedAuthorities(new ArrayList<>());
        userRepository.save(user);
        System.out.println("Bootstrap: created service account '" + SERVICE_ACCOUNT_USERNAME + "'");
    }

    private void ensureAdmins() {
        if (adminUsers == null || adminUsers.isBlank()) return;
        for (String name : adminUsers.split(",")) {
            String username = name.trim();
            if (username.isEmpty()) continue;
            userRepository.findByUsername(username).ifPresentOrElse(user -> {
                if (hasAuthority(user, ADMIN_AUTHORITY)) return;
                user.addAuthority(ADMIN_AUTHORITY);
                userRepository.save(user);
                System.out.println("Bootstrap: granted '" + ADMIN_AUTHORITY + "' to " + username);
            }, () -> System.out.println(
                    "Bootstrap: admin user '" + username + "' doesn't exist yet — will retry next start"));
        }
    }

    private boolean hasAuthority(User user, String authority) {
        if (user.getGrantedAuthorities() == null) return false;
        return user.getGrantedAuthorities().stream()
                .map(GrantedAuthority::getAuthority)
                .anyMatch(authority::equals);
    }
}
