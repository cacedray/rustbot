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
    // Looked up on EVERY authenticated request (JWT subject -> user), and now
    // UNIQUE. It was deliberately non-unique before, on the reasoning that
    // registration's existsByUsername check was enough and a unique index would
    // brick startup on legacy duplicate data. But check-then-act is a race: two
    // simultaneous registrations of the same name both pass the check, and the
    // duplicate then makes findByUsername throw on every request — permanently
    // bricking BOTH accounts, deliberately triggerable by anyone.
    //
    // The startup concern is real but one-time: verify zero duplicates before
    // deploying this. Registration also catches DuplicateKeyException
    // now, so the losing side of the race gets a clean "username taken".
    @Indexed(unique = true)
    public String username;
    public String password;
    // Steam login identity (SteamID64). Was a declared-but-never-written field;
    // since Steam OpenID login it is THE auth key: the JWT subject is the
    // steamId whenever an account has one (see UsrDetails.principal). Unique so
    // one Steam account can never map to two users; sparse because service
    // accounts (`server`) and legacy password-only users have none.
    @Indexed(unique = true, sparse = true)
    public String steamId;
    // Steam persona (display) name as of the LAST Steam login — captured so
    // in-game chat names can be mapped to accounts later. Not unique, not an
    // identity: personas change freely; steamId is the key.
    public String steamName;
    // Resolved on every Discord interaction (findByDiscordId) and was unindexed.
    // Sparse because it is null for everyone who has not paired Discord, and a
    // non-sparse index on a mostly-null field is mostly wasted.
    @Indexed(sparse = true)
    public String discordId;
    // Steam avatar URL (avatarMedium out of the same keyless profile XML the
    // persona comes from), refreshed on every Steam login. Display only — the
    // friends panel renders it.
    public String steamAvatar;

    // --- Command-authority standing list (friends & roles) ---
    // Steam ids this user TRUSTS, account-wide and cross-wipe: Member in the
    // team chat of EVERY bot this user owns, and input rights on dashboards
    // shared through the friend/team mechanism. Friends land here on accept;
    // in-game !trust adds ids that may have no account at all.
    public List<String> trustedSteamIds;
    // The officer flag on the same standing list (chat: !admin / !unadmin):
    // may !auth teammates for the wipe and start/stop this user's bots from a
    // shared dashboard. An officer id is always also trusted (grants imply
    // it, !untrust drops both).
    public List<String> officerSteamIds;
    // Last-known in-game name per standing-list id, captured at grant time so
    // the dashboard can say who a bare steamId is. Display only, best-effort.
    public java.util.HashMap<String, String> standingNames;

    // Bumped to invalidate every token already issued for this account. A JWT
    // carries the version it was minted at, so a mismatch is rejected on the next
    // request — which is the whole mechanism for "log out everywhere", "this token
    // was stolen" and "ban this account". Before it, a 24h token could not be
    // taken back by any means. null on documents that predate the field = 0.
    @JsonIgnore
    public Integer tokenVersion;

    // false disables the account: login is refused and every existing session
    // stops authenticating. null (the default for existing documents) = enabled.
    @JsonIgnore
    public Boolean enabled;

    public int tokenVersionOrZero() {
        return tokenVersion == null ? 0 : tokenVersion;
    }

    public boolean isEnabled() {
        return !Boolean.FALSE.equals(enabled);
    }
    // Desired FCM-listener state, persisted so listeners survive app/backend
    // restarts. null = the user has never expressed a preference, and what that
    // means is PER STACK (app.fcm-listen-by-default):
    //   prod  -> true.  Alerts are the product; a paired user expects raid
    //                   pushes without hunting for a toggle.
    //   test  -> false. Test holds a COPY of prod's credentials, and a listener
    //                   there contends with prod's for the same push
    //                   registration. Opt-in means an accidental `up -d` on the
    //                   old prod box cannot quietly take pushes away from the
    //                   live one.
    @JsonIgnore
    public Boolean fcmListening;

    /**
     * Whether this user's listener should run. The caller supplies what an
     * unset flag means, because that answer belongs to the deployment rather
     * than to the document — see {@code app.fcm-listen-by-default}.
     */
    public boolean wantsFcmListener(boolean defaultWhenUnset) {
        return fcmListening == null ? defaultWhenUnset : fcmListening;
    }

    // How many bots this account may have RUNNING AT THE SAME TIME. It may own as
    // many as it likes (pairing is uncapped by default, see
    // app.max-bots-per-user); this is how many of them can be switched on
    // together, because a running bot is what
    // actually costs a Rust+ websocket, a 1.5s team poll and one of the game
    // server's five connection slots per source IP.
    //
    // null = use the deployment default (app.max-running-bots-per-user), which is
    // where every account sits today. The per-account override exists so a paid
    // tier can raise it for one user without a redeploy, and so lowering the
    // default later cannot silently demote someone who was promised more.
    public Integer maxRunningBots;

    // Bot access is resolved from the bots themselves (RustPlusBot.ownerId /
    // allowedUsers) via BotRepository, so there is no denormalized list to keep in
    // sync on the user document.
    public List<GrantedAuthority> grantedAuthorities;

    public boolean hasAuthority(String authority) {
        if (grantedAuthorities == null) return false;
        return grantedAuthorities.stream()
                .map(GrantedAuthority::getAuthority)
                .anyMatch(authority::equals);
    }

    /**
     * Idempotent. The list is a set in everything but its type, and a doubled
     * grant would render twice in the admin panel and need two revokes to undo.
     */
    public void addAuthority(String authority) {
        if (grantedAuthorities == null) grantedAuthorities = new ArrayList<>();
        if (hasAuthority(authority)) return;
        grantedAuthorities.add(new SimpleGrantedAuthority(authority));
    }

    /**
     * Matches on the authority STRING, not on object identity: what Mongo reads
     * back is a freshly constructed SimpleGrantedAuthority, never the instance
     * that was added.
     *
     * @return true if something was actually removed.
     */
    public boolean removeAuthority(String authority) {
        if (grantedAuthorities == null) return false;
        return grantedAuthorities.removeIf(a -> authority.equals(a.getAuthority()));
    }

    /** The plain strings, for DTOs and logs. Never null. */
    public List<String> authorityNames() {
        if (grantedAuthorities == null) return List.of();
        return grantedAuthorities.stream().map(GrantedAuthority::getAuthority).toList();
    }
}
