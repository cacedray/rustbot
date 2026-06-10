package nrck.rustplusBackend.model;

import com.fasterxml.jackson.annotation.JsonIgnore;
import lombok.Getter;
import lombok.Setter;
import org.springframework.data.annotation.Id;
import org.springframework.data.mongodb.core.mapping.Document;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.core.authority.SimpleGrantedAuthority;

import java.util.ArrayList;
import java.util.List;

@Document(collection = "users")
@Getter @Setter
public class User {
    @Id
    public String id;
    @JsonIgnore
    public String credId;
    public String username;
    public String password;
    public String steamId;
    public String discordId;

    public List<String> sharedBots;
    public List<GrantedAuthority> grantedAuthorities;

    public void addSharedBot(String userId) {
        if (sharedBots == null) sharedBots = new ArrayList<>();
        sharedBots.add(userId);
    }

    public void removeSharedBot(String userId) {
        if (sharedBots == null) sharedBots = new ArrayList<>();
        sharedBots.remove(userId);
    }

    public void addAuthority(String authority) {
        if (grantedAuthorities == null) grantedAuthorities = new ArrayList<>();
        grantedAuthorities.add(new SimpleGrantedAuthority(authority));
    }
}
