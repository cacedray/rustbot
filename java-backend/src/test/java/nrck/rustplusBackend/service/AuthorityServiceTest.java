package nrck.rustplusBackend.service;

import nrck.rustplusBackend.Authorities;
import nrck.rustplusBackend.StartupBootstrap;
import nrck.rustplusBackend.UsrDetails;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.observability.EventLog;
import nrck.rustplusBackend.repo.UserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.authority.SimpleGrantedAuthority;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

/**
 * The rules that keep the replacement for {@code POST /user/addAuthority} from
 * being the same hole again: who may call it, what may be granted, and who may
 * be targeted.
 */
class AuthorityServiceTest {

    private UserRepository userRepository;
    private AuthorityService service;

    @BeforeEach
    void setUp() {
        userRepository = mock(UserRepository.class);
        service = new AuthorityService(userRepository, new EventLog());
    }

    private static Authentication caller(String username, String... authorities) {
        UsrDetails details = new UsrDetails("id-" + username, username, "pw",
                Arrays.stream(authorities).map(SimpleGrantedAuthority::new).toList(),
                0, true, username);
        return new UsernamePasswordAuthenticationToken(details, null, details.getAuthorities());
    }

    private User target(String username, String... authorities) {
        User user = new User();
        user.setUsername(username);
        user.setGrantedAuthorities(new ArrayList<>());
        for (String authority : authorities) user.addAuthority(authority);
        when(userRepository.findByUsername(username)).thenReturn(Optional.of(user));
        return user;
    }

    @Test
    void ownerCanGrantAdmin() {
        User logan = target("logan");

        ResponseEntity<String> res = service.setAuthority(
                caller("Nils", Authorities.OWNER, Authorities.ADMIN), "logan", Authorities.ADMIN, true);

        assertEquals(HttpStatus.OK, res.getStatusCode());
        assertTrue(logan.hasAuthority(Authorities.ADMIN));
        verify(userRepository).save(logan);
    }

    @Test
    void ownerCanRevoke() {
        User logan = target("logan", Authorities.ADMIN);

        ResponseEntity<String> res = service.setAuthority(
                caller("Nils", Authorities.OWNER, Authorities.ADMIN), "logan", Authorities.ADMIN, false);

        assertEquals(HttpStatus.OK, res.getStatusCode());
        assertFalse(logan.hasAuthority(Authorities.ADMIN));
    }

    /** The whole point of the tier: an admin cannot mint more admins. */
    @Test
    void plainAdminIsRefused() {
        User logan = target("logan");

        ResponseEntity<String> res = service.setAuthority(
                caller("logan2", Authorities.ADMIN), "logan", Authorities.ADMIN, true);

        assertEquals(HttpStatus.FORBIDDEN, res.getStatusCode());
        assertFalse(logan.hasAuthority(Authorities.ADMIN));
        verify(userRepository, never()).save(any());
    }

    /** owner is env-only — no request may hand it out, not even the owner's. */
    @Test
    void ownerAuthorityItselfIsNotGrantable() {
        ResponseEntity<String> res = service.setAuthority(
                caller("Nils", Authorities.OWNER, Authorities.ADMIN), "logan", Authorities.OWNER, true);

        assertEquals(HttpStatus.BAD_REQUEST, res.getStatusCode());
        verify(userRepository, never()).findByUsername(anyString());
    }

    /** Nor may the node-bot's bypass-everything authority be handed to a person. */
    @Test
    void serviceAuthorityIsNotGrantable() {
        ResponseEntity<String> res = service.setAuthority(
                caller("Nils", Authorities.OWNER, Authorities.ADMIN), "logan", Authorities.SERVICE, true);

        assertEquals(HttpStatus.BAD_REQUEST, res.getStatusCode());
    }

    @Test
    void unknownAuthorityIsRefused() {
        ResponseEntity<String> res = service.setAuthority(
                caller("Nils", Authorities.OWNER, Authorities.ADMIN), "logan", "addAuthorities", true);

        assertEquals(HttpStatus.BAD_REQUEST, res.getStatusCode());
    }

    /** Includes the owner editing themselves: OWNER_USERS would undo it at boot. */
    @Test
    void ownersAreNotValidTargets() {
        User nils = target("Nils", Authorities.OWNER, Authorities.ADMIN);

        ResponseEntity<String> res = service.setAuthority(
                caller("Nils", Authorities.OWNER, Authorities.ADMIN), "Nils", Authorities.ADMIN, false);

        assertEquals(HttpStatus.FORBIDDEN, res.getStatusCode());
        assertTrue(nils.hasAuthority(Authorities.ADMIN));
    }

    @Test
    void serviceAccountIsNotAValidTarget() {
        User server = target(StartupBootstrap.SERVICE_ACCOUNT_USERNAME, Authorities.SERVICE);

        ResponseEntity<String> res = service.setAuthority(
                caller("Nils", Authorities.OWNER, Authorities.ADMIN),
                StartupBootstrap.SERVICE_ACCOUNT_USERNAME, Authorities.ADMIN, true);

        assertEquals(HttpStatus.FORBIDDEN, res.getStatusCode());
        assertFalse(server.hasAuthority(Authorities.ADMIN));
    }

    @Test
    void unknownUserIs404() {
        when(userRepository.findByUsername("ghost")).thenReturn(Optional.empty());

        ResponseEntity<String> res = service.setAuthority(
                caller("Nils", Authorities.OWNER, Authorities.ADMIN), "ghost", Authorities.ADMIN, true);

        assertEquals(HttpStatus.NOT_FOUND, res.getStatusCode());
    }

    /** A double-click, or a panel acting on a stale row, must not read as an error. */
    @Test
    void repeatedGrantIsANoOp() {
        User logan = target("logan", Authorities.ADMIN);

        ResponseEntity<String> res = service.setAuthority(
                caller("Nils", Authorities.OWNER, Authorities.ADMIN), "logan", Authorities.ADMIN, true);

        assertEquals(HttpStatus.OK, res.getStatusCode());
        assertEquals(List.of(Authorities.ADMIN), logan.authorityNames());
        verify(userRepository, never()).save(any());
    }

    /** Granting twice must not leave two entries that then need two revokes. */
    @Test
    void grantsDoNotDuplicate() {
        User logan = target("logan");
        logan.addAuthority(Authorities.INVITE);
        logan.addAuthority(Authorities.INVITE);

        assertEquals(List.of(Authorities.INVITE), logan.authorityNames());
        assertTrue(logan.removeAuthority(Authorities.INVITE));
        assertFalse(logan.hasAuthority(Authorities.INVITE));
    }
}
