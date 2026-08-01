package nrck.rustplusBackend;

import java.util.Locale;
import java.util.Set;

/**
 * Usernames the public may not register.
 *
 * <p>The load-bearing entry is {@code server}: the node-bot's service account is
 * still identified by that literal username (see
 * {@code RustPlusService.isServiceAccount} and {@code ChatLogService.append}), and
 * it operates on every bot in the system. On a fresh database deployed without
 * {@code SERVICE_ACCOUNT_PASSWORD} the name is simply unclaimed — before this
 * list, the first stranger to register it inherited the whole fleet.
 *
 * <p>The rest are the usual impersonation handles. They are cheap to deny and
 * expensive to take back once someone is using one.
 */
public final class ReservedUsernames {

    private static final Set<String> RESERVED = Set.of(
            StartupBootstrap.SERVICE_ACCOUNT_USERNAME,
            StartupBootstrap.ADMIN_AUTHORITY,
            "administrator",
            "root",
            "system",
            "support",
            "help",
            "moderator",
            "mod",
            "staff",
            "owner",
            "bot",
            "rustbot",
            "official",
            "security",
            "billing",
            "null",
            "undefined",
            "anonymous",
            "me");

    /**
     * A JWT subject is a steamId for Steam accounts and a username for everyone
     * else, and {@code CustomUserDetailsService} tells them apart by SHAPE:
     * seventeen digits is looked up as a steamId first. So an account with no
     * steamId and a seventeen-digit username would authenticate as whichever
     * Steam user owns that SteamID64 — same subject, same {@code tv} claim
     * (both default to 0), different account.
     *
     * <p>Not reachable today, because registration is Steam-only and every
     * registrable account therefore has a steamId. It becomes reachable the
     * moment any account exists without one: a legacy password account, a
     * configurable service account, a dev seed, any future non-Steam signup. It
     * is one line away from being a privilege escalation, so the shape is
     * refused rather than the situation being remembered.
     */
    private static final java.util.regex.Pattern STEAM_ID_SHAPE = java.util.regex.Pattern.compile("^\\d{17}$");

    private ReservedUsernames() {
    }

    public static boolean isReserved(String username) {
        if (username == null) return false;
        String candidate = username.trim();
        if (STEAM_ID_SHAPE.matcher(candidate).matches()) return true;
        return RESERVED.contains(candidate.toLowerCase(Locale.ROOT));
    }
}
