package nrck.rustplusBackend;

import lombok.Getter;
import lombok.Setter;
import lombok.ToString;
import nrck.rustplusBackend.model.User;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.core.userdetails.UserDetails;

import java.util.Collection;

@Getter @Setter
public class UsrDetails implements UserDetails {

    private final String id;
    private final String username;
    private final String password;
    private final Collection<? extends GrantedAuthority> authorities;
    private final int tokenVersion;
    private final boolean enabled;
    // The account's auth key and JWT subject: steamId when the account has one
    // (Steam login), else the username (service accounts, legacy password
    // users). getUsername() deliberately KEEPS returning the human username —
    // authentication.getName() feeds admin checks, session revocation and chat
    // attribution all over the codebase, and those speak usernames.
    private final String principal;

    public UsrDetails(String id, String username, String password, Collection<? extends GrantedAuthority> authorities,
                      int tokenVersion, boolean enabled, String principal) {
        this.id = id;
        this.username = username;
        this.password = password;
        this.authorities = authorities;
        this.tokenVersion = tokenVersion;
        this.enabled = enabled;
        this.principal = principal;
    }

    public static UsrDetails fromUser(User user) {
        return new UsrDetails(
                user.getId(),
                user.getUsername(),
                user.getPassword(),
                user.getGrantedAuthorities(),
                user.tokenVersionOrZero(),
                user.isEnabled(),
                user.getSteamId() != null && !user.getSteamId().isBlank()
                        ? user.getSteamId()
                        : user.getUsername()
        );
    }

    /** JWT subject for this account: steamId if linked, else username. */
    public String principal() {
        return this.principal;
    }

    /** The account's current token version — a JWT minted at any other value is stale. */
    public int tokenVersion() {
        return this.tokenVersion;
    }

    @Override
    public boolean isEnabled() {
        return this.enabled;
    }

    @Override
    public Collection<? extends GrantedAuthority> getAuthorities() {
        return this.authorities;
    }

    @Override
    public String getPassword() {
        return this.password;
    }

    @Override
    public String getUsername() {
        return this.username;
    }

    public String usrId() {
        return this.id;
    }

    @Override
    public String toString() {
        return String.format("{\"username\":\"%s\",\"userId\":\"%s\"}", this.username, this.id);
    }
}
