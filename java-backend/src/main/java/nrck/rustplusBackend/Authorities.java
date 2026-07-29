package nrck.rustplusBackend;

import java.util.List;

/**
 * Every authority the system understands, in one place.
 *
 * <p>Authorities are free-form strings on the user document, which is fine until
 * something starts handing them out: a typo grants nothing and looks like it
 * worked, and a wrong string grants far too much. This is the allowlist that
 * makes granting them through the API safe.
 *
 * <p>The tiers, high to low:
 * <ul>
 *   <li>{@link #OWNER} — may change other accounts' authorities. Nothing else does.</li>
 *   <li>{@link #ADMIN} — the whole admin panel, and implicitly every operator
 *       permission below it (see {@link AuthUtils#hasAuthOrAdmin}).</li>
 *   <li>{@link #INVITE} — may mint invite codes, and nothing more.</li>
 * </ul>
 * {@link #SERVICE} sits outside the ladder: it marks the node-bot's own account,
 * not a person.
 */
public final class Authorities {

    /**
     * Full admin panel: every bot in the system, start/stop on any of them, the
     * live consoles, chat transcripts and the user list.
     */
    public static final String ADMIN = "admin";

    /**
     * Above admin: the only tier allowed to change anyone else's authorities.
     *
     * <p>Deliberately NOT grantable through the API. It comes from OWNER_USERS in
     * the deployment environment, so becoming an owner needs access to the server
     * rather than a session belonging to someone who already is one — which is
     * the whole reason the previous self-service grant endpoint was deleted.
     */
    public static final String OWNER = "owner";

    /**
     * The node-bot's own account. Bypasses every per-bot access check, so it is
     * machine-to-machine only and never appears in the grantable set.
     */
    public static final String SERVICE = "service";

    /** May mint one-time invite codes. Registration is invite-gated. */
    public static final String INVITE = "generateRegistrationToken";

    /**
     * One grantable authority as the admin panel shows it. The label and blurb
     * live here rather than in the SPA so there is exactly one description of
     * what a role means, and the panel cannot drift from what the backend
     * enforces.
     */
    public record Grantable(String name, String label, String description) {
    }

    /**
     * What may be granted or revoked through the admin panel.
     *
     * <p>{@link #OWNER} and {@link #SERVICE} are absent on purpose: one is the
     * tier doing the granting, the other belongs to a machine. Neither is a thing
     * to click.
     */
    public static final List<Grantable> GRANTABLE = List.of(
            new Grantable(ADMIN, "Admin",
                    "Sees every bot in the system, can start and stop any of them, "
                            + "and can read the live consoles and chat logs."),
            new Grantable(INVITE, "Invites",
                    "Can mint one-time invite codes from their own user settings."));

    /**
     * Authorities that used to mean something and no longer do.
     *
     * <p>{@code addAuthorities} gated {@code POST /user/addAuthority} — the
     * endpoint that let its own holder grant themselves anything, deleted for
     * exactly that reason. Nothing has read it since, but it is still sitting on
     * the accounts that had it, where it reads like a live grant to anyone
     * looking at the user list and has to be looked up to discover it is inert.
     *
     * <p>Stripped from live documents at boot by {@code StartupBootstrap}, rather
     * than by a one-off database edit: that way every stack cleans itself on the
     * next deploy, and a restore of a backup predating the cleanup does not
     * quietly bring it back.
     */
    public static final List<String> RETIRED = List.of("addAuthorities");

    public static boolean isGrantable(String authority) {
        return GRANTABLE.stream().anyMatch(g -> g.name().equals(authority));
    }

    private Authorities() {
    }
}
