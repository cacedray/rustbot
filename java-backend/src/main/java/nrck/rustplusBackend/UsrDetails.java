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

    public UsrDetails(String id, String username, String password, Collection<? extends GrantedAuthority> authorities) {
        this.id = id;
        this.username = username;
        this.password = password;
        this.authorities = authorities;
    }

    public static UsrDetails fromUser(User user) {
        return new UsrDetails(
                user.getId(),
                user.getUsername(),
                user.getPassword(),
                user.getGrantedAuthorities()
        );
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
