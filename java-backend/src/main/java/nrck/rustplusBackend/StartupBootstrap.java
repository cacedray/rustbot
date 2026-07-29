package nrck.rustplusBackend;

import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.UserRepository;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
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
 *   <li>{@code OWNER_USERS} — same shape, for the {@code owner} authority: the
 *       only tier that may change other accounts' authorities. Env-only by
 *       design, so the top of the ladder cannot be reached through the API.</li>
 * </ul>
 */
@Component
public class StartupBootstrap implements ApplicationRunner {

    // slf4j, not System.out: the admin console's backend tab is a Logback
    // appender, so a println is visible in `docker logs` and invisible in the
    // panel. Granting admin is logged at WARN deliberately - it is the single
    // most privileged thing that happens automatically at boot, and it should
    // stand out in a tail rather than blend into the startup noise.
    private static final Logger log = LoggerFactory.getLogger(StartupBootstrap.class);

    // Aliases kept so the security config and the services that reference them
    // don't have to churn; Authorities is the one place they are defined.
    public static final String ADMIN_AUTHORITY = Authorities.ADMIN;
    // Public because it is a reserved name (see ReservedUsernames) — this account
    // bypasses every per-bot access check, so nobody else may ever hold it.
    public static final String SERVICE_ACCOUNT_USERNAME = "server";
    /**
     * Marks the node-bot's own account. Used to gate the machine-to-machine
     * routes (/discord/**) on something the security layer can actually see,
     * instead of matching a username string in each service.
     */
    public static final String SERVICE_AUTHORITY = Authorities.SERVICE;

    private final UserRepository userRepository;
    private final PasswordEncoder passwordEncoder;

    @Value("${service-account.password:}")
    private String serviceAccountPassword;

    @Value("${admin.users:}")
    private String adminUsers;

    @Value("${owner.users:}")
    private String ownerUsers;

    public StartupBootstrap(UserRepository userRepository, PasswordEncoder passwordEncoder) {
        this.userRepository = userRepository;
        this.passwordEncoder = passwordEncoder;
    }

    @Override
    public void run(ApplicationArguments args) {
        ensureServiceAccount();
        ensureServiceAuthority();
        ensureAdmins();
        ensureOwners();
        pruneRetiredAuthorities();
    }

    /**
     * Strip authorities that no longer mean anything (see
     * {@link Authorities#RETIRED}). The only step here that REVOKES — safe
     * precisely because these grant nothing: no code path reads them, so the
     * removal cannot take a capability away from anyone.
     *
     * <p>A full scan, but once per boot over a collection the size of the user
     * base, and it writes only the documents that actually carry one.
     */
    private void pruneRetiredAuthorities() {
        userRepository.findAll().forEach(user -> {
            boolean changed = false;
            for (String retired : Authorities.RETIRED) {
                if (!user.removeAuthority(retired)) continue;
                log.warn("Bootstrap: removed retired authority '{}' from {}", retired, user.getUsername());
                changed = true;
            }
            if (changed) userRepository.save(user);
        });
    }

    private void ensureServiceAccount() {
        if (serviceAccountPassword == null || serviceAccountPassword.isBlank()) return;
        if (userRepository.existsByUsername(SERVICE_ACCOUNT_USERNAME)) return;

        User user = new User();
        user.setUsername(SERVICE_ACCOUNT_USERNAME);
        user.setPassword(passwordEncoder.encode(serviceAccountPassword));
        user.setGrantedAuthorities(new ArrayList<>());
        userRepository.save(user);
        log.info("Bootstrap: created service account '{}'", SERVICE_ACCOUNT_USERNAME);
    }

    /**
     * Grant-only and idempotent, and deliberately NOT inside ensureServiceAccount:
     * that one returns early when the account already exists (the normal case on a
     * live database), which would leave the long-standing prod service account
     * without the authority the /discord routes are now gated on.
     *
     * <p>{@link Authorities#INVITE} rides along because the community Discord bot
     * mints invite codes for approved beta requests and logs in as this same
     * account. It widens nothing that matters: {@code service} already bypasses
     * every per-bot access check, so anything holding these credentials could
     * already do far more than hand out a registration code. What it does cost is
     * attribution, which is why {@code GET /user/genToken} takes a {@code for=}
     * label — {@code actor} is "server" for every code this path mints.
     */
    private void ensureServiceAuthority() {
        userRepository.findByUsername(SERVICE_ACCOUNT_USERNAME).ifPresent(user -> {
            boolean changed = false;
            for (String authority : new String[]{SERVICE_AUTHORITY, Authorities.INVITE}) {
                if (user.hasAuthority(authority)) continue;
                user.addAuthority(authority);
                log.info("Bootstrap: granted '{}' to {}", authority, SERVICE_ACCOUNT_USERNAME);
                changed = true;
            }
            if (changed) userRepository.save(user);
        });
    }

    private void ensureAdmins() {
        grant(adminUsers, "admin", ADMIN_AUTHORITY);
    }

    /**
     * OWNER_USERS: the accounts allowed to change other people's authorities.
     *
     * <p>Grants {@code admin} alongside {@code owner} — the user-admin controls
     * live inside the admin panel, so an owner who could not open it would own
     * nothing.
     *
     * <p>Falls back to ADMIN_USERS when unset so an upgraded deployment that has
     * never heard of OWNER_USERS ends up with a working top tier rather than one
     * nobody holds (which would make authorities uneditable until someone edited
     * Mongo — exactly the state this replaces). Every stack here sets it
     * explicitly, so the fallback is for the upgrade, not for normal operation.
     *
     * <p>Grant-only like the rest of this class: taking the owner tier back means
     * removing the name from OWNER_USERS <em>and</em> pulling the authority off
     * the document, because a restart will not do it for you.
     */
    private void ensureOwners() {
        String names = ownerUsers == null || ownerUsers.isBlank() ? adminUsers : ownerUsers;
        grant(names, "owner", Authorities.OWNER, ADMIN_AUTHORITY);
    }

    private void grant(String csvUsernames, String what, String... authorities) {
        if (csvUsernames == null || csvUsernames.isBlank()) return;
        for (String name : csvUsernames.split(",")) {
            String username = name.trim();
            if (username.isEmpty()) continue;
            userRepository.findByUsername(username).ifPresentOrElse(user -> {
                boolean changed = false;
                for (String authority : authorities) {
                    if (user.hasAuthority(authority)) continue;
                    user.addAuthority(authority);
                    log.warn("Bootstrap: granted '{}' to {}", authority, username);
                    changed = true;
                }
                if (changed) userRepository.save(user);
            }, () -> log.info(
                    "Bootstrap: {} user '{}' doesn't exist yet - will retry next start", what, username));
        }
    }
}
