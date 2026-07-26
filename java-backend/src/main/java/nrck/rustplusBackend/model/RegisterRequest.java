package nrck.rustplusBackend.model;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import lombok.Getter;
import lombok.Setter;

/**
 * These constraints only run because the controller now annotates the body with
 * {@code @Valid}. Before that, {@code @Valid} appeared nowhere in the codebase,
 * so the old {@code @NotNull}s here were decorative: {@code ""} was a valid
 * password and a null one produced a 500 out of the password encoder.
 */
@Getter @Setter
public class RegisterRequest {

    @NotBlank(message = "Username is required.")
    @Size(min = 3, max = 32, message = "Username must be between 3 and 32 characters.")
    @Pattern(regexp = "^[A-Za-z0-9_-]+$",
            message = "Username may only contain letters, digits, underscores and hyphens.")
    String username;

    // Upper bound is not arbitrary: BCrypt silently ignores everything past 72
    // bytes, so accepting longer would mean quietly not honouring the tail of
    // someone's passphrase.
    @NotBlank(message = "Password is required.")
    @Size(min = 12, max = 72, message = "Password must be between 12 and 72 characters.")
    String password;

    @NotBlank(message = "An invite code is required.")
    String oneTimeToken;
}
