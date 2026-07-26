package nrck.rustplusBackend.model;

import jakarta.validation.constraints.NotBlank;
import lombok.Getter;
import lombok.Setter;

/**
 * Attach the just-verified SteamID (carried by the ticket) to an EXISTING
 * password account — the migration path for accounts that predate Steam login.
 * The password check is what authorizes the link.
 */
@Getter @Setter
public class SteamLinkRequest {

    @NotBlank(message = "Registration ticket is required.")
    String ticket;

    @NotBlank(message = "Username is required.")
    String username;

    @NotBlank(message = "Password is required.")
    String password;
}
