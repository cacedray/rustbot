package nrck.rustplusBackend;

import org.springframework.security.core.Authentication;
import org.springframework.security.core.userdetails.UserDetails;

public class AuthUtils {

    public static boolean hasAuth(Authentication auth, String perm) {
        UserDetails userDetails = (UserDetails) auth.getPrincipal();
        return userDetails.getAuthorities().stream()
                .anyMatch(grantedAuthority -> grantedAuthority.getAuthority().equals(perm));
    }

    /**
     * The system admin ({@link StartupBootstrap#ADMIN_AUTHORITY}, granted via
     * ADMIN_USERS) implicitly holds every operator permission. Without this the
     * two grants drifted apart in prod: the panel admin could see /admin but not
     * mint registration tokens, while the legacy "admin" account could mint them
     * but never reach the panel.
     */
    public static boolean hasAuthOrAdmin(Authentication auth, String perm) {
        return hasAuth(auth, StartupBootstrap.ADMIN_AUTHORITY) || hasAuth(auth, perm);
    }

    /**
     * The owner tier — the only one that may change another account's
     * authorities. Note this is NOT implied by admin: an admin who could promote
     * other admins would make the tier meaningless, since any of them could then
     * promote anyone. Granted from OWNER_USERS at boot and never through the API
     * (see {@link Authorities#OWNER}).
     */
    public static boolean isOwner(Authentication auth) {
        return hasAuth(auth, Authorities.OWNER);
    }

}
