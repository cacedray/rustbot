package nrck.rustplusBackend.model;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import lombok.Getter;
import lombok.Setter;

/**
 * Second step of a first-time Steam login: the callback handed the browser a
 * short-lived registration ticket (proving WHICH SteamID was just verified),
 * and the user picks a username + supplies an invite code. No password — the
 * account's credential IS the Steam login.
 */
@Getter @Setter
public class SteamRegisterRequest {

    @NotBlank(message = "Registration ticket is required.")
    String ticket;

    // The username rulebook, and since password registration was retired the ONLY
    // copy of it — this is the one place a new account's name is validated.
    @NotBlank(message = "Username is required.")
    @Size(min = 3, max = 32, message = "Username must be between 3 and 32 characters.")
    @Pattern(regexp = "^[A-Za-z0-9_-]+$",
            message = "Username may only contain letters, digits, underscores and hyphens.")
    String username;

    @NotBlank(message = "An invite code is required.")
    String oneTimeToken;
}
