package nrck.rustplusBackend;

import org.springframework.security.core.Authentication;
import org.springframework.security.core.userdetails.UserDetails;

public class AuthUtils {

    public static boolean hasAuth(Authentication auth, String perm) {
        UserDetails userDetails = (UserDetails) auth.getPrincipal();
        return userDetails.getAuthorities().stream()
                .anyMatch(grantedAuthority -> grantedAuthority.getAuthority().contains(perm));
    }

}
