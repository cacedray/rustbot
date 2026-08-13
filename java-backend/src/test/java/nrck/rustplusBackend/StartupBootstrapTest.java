package nrck.rustplusBackend;

import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.UserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.security.crypto.password.PasswordEncoder;

import java.util.ArrayList;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

/**
 * The one step of the boot sequence that REVOKES rather than grants.
 *
 * <p>{@code serviceAccountPassword}, {@code adminUsers} and {@code ownerUsers} are
 * {@code @Value} fields and stay null here, which every other step treats as
 * "nothing configured" and skips — so this exercises the prune on its own.
 */
class StartupBootstrapTest {

    private UserRepository userRepository;
    private StartupBootstrap bootstrap;

    @BeforeEach
    void setUp() {
        userRepository = mock(UserRepository.class);
        bootstrap = new StartupBootstrap(userRepository, mock(PasswordEncoder.class));
    }

    private static User user(String username, String... authorities) {
        User user = new User();
        user.setUsername(username);
        user.setGrantedAuthorities(new ArrayList<>());
        for (String authority : authorities) user.addAuthority(authority);
        return user;
    }

    @Test
    void retiredAuthoritiesAreStrippedAtBoot() {
        // "generateRegistrationToken" is the retired invite authority — a live
        // database still carries it on the service account and on anyone who
        // could mint invites before sign-ups opened.
        User legacy = user("admin", Authorities.ADMIN, "addAuthorities", "generateRegistrationToken");
        when(userRepository.findAll()).thenReturn(List.of(legacy));

        bootstrap.run(null);

        // The retired ones go; the live one they sat next to must not.
        assertEquals(List.of(Authorities.ADMIN), legacy.authorityNames());
        verify(userRepository).save(legacy);
    }

    /** Boot must not rewrite every user document on every restart. */
    @Test
    void untouchedAccountsAreNotSaved() {
        User clean = user("logan", Authorities.ADMIN);
        when(userRepository.findAll()).thenReturn(List.of(clean));

        bootstrap.run(null);

        assertEquals(List.of(Authorities.ADMIN), clean.authorityNames());
        verify(userRepository, never()).save(any());
    }

    /** A document that predates the authorities field at all. */
    @Test
    void nullAuthorityListIsSurvivable() {
        User ancient = new User();
        ancient.setUsername("ancient");
        when(userRepository.findAll()).thenReturn(List.of(ancient));

        assertDoesNotThrow(() -> bootstrap.run(null));
        verify(userRepository, never()).save(any());
    }
}
