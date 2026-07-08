package nrck.rustplusBackend.model;

import com.fasterxml.jackson.annotation.JsonIgnore;
import lombok.Getter;
import lombok.Setter;
import org.springframework.data.annotation.Id;
import org.springframework.data.mongodb.core.index.Indexed;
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
    // Looked up on EVERY authenticated request (JWT subject -> user). Non-unique
    // index on purpose: uniqueness is enforced at registration (existsByUsername),
    // and a unique index would brick startup if legacy data ever held a duplicate.
    @Indexed
    public String username;
    public String password;
    public String steamId;
    public String discordId;
    // Desired FCM-listener state, persisted so listeners survive app/backend
    // restarts. null = never touched = ON as soon as credentials exist (the
    // listener is always-on unless the user turns it off in settings).
    @JsonIgnore
    public Boolean fcmListening;

    // The listener should run unless the user explicitly disabled it.
    public boolean wantsFcmListener() {
        return !Boolean.FALSE.equals(fcmListening);
    }

    // Bot access is resolved from the bots themselves (RustPlusBot.ownerId /
    // allowedUsers) via BotRepository, so there is no denormalized list to keep in
    // sync on the user document.
    public List<GrantedAuthority> grantedAuthorities;

    public void addAuthority(String authority) {
        if (grantedAuthorities == null) grantedAuthorities = new ArrayList<>();
        grantedAuthorities.add(new SimpleGrantedAuthority(authority));
    }
}
