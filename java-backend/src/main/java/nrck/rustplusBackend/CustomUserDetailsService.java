package nrck.rustplusBackend;

import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.UserRepository;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.core.userdetails.UsernameNotFoundException;
import org.springframework.stereotype.Service;

@Service
public class CustomUserDetailsService implements UserDetailsService {

    private final UserRepository userRepository;

    public CustomUserDetailsService(UserRepository userRepository) {
        this.userRepository = userRepository;
    }

    // A SteamID64 is exactly 17 digits — usernames allow digits too, so the
    // shape check only decides which lookup to TRY FIRST; the other remains
    // the fallback either way.
    private static final java.util.regex.Pattern STEAM_ID_SHAPE =
            java.util.regex.Pattern.compile("^\\d{17}$");

    /**
     * Resolves a PRINCIPAL, not just a username: JWT subjects are the steamId
     * for Steam-linked accounts and the username for everyone else (service
     * accounts, legacy password users), and both arrive here.
     */
    @Override
    public UserDetails loadUserByUsername(String principal) throws UsernameNotFoundException {
        User user = (STEAM_ID_SHAPE.matcher(principal == null ? "" : principal).matches()
                ? userRepository.findBySteamId(principal).or(() -> userRepository.findByUsername(principal))
                : userRepository.findByUsername(principal))
                .orElseThrow(() -> new UsernameNotFoundException(principal));

        return UsrDetails.fromUser(user);
    }
}
