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

    private ReservedUsernames() {
    }

    public static boolean isReserved(String username) {
        if (username == null) return false;
        return RESERVED.contains(username.trim().toLowerCase(Locale.ROOT));
    }
}
