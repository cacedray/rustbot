package nrck.rustplusBackend.model;

import jakarta.validation.constraints.NotBlank;
import lombok.AllArgsConstructor;
import lombok.Getter;
import lombok.Setter;

@AllArgsConstructor
@Getter
@Setter
public class LoginRequest {

    // Not a policy check — deliberately no length/charset rules here, or an old
    // account whose password predates the registration policy could no longer log
    // in. This only stops null/blank reaching the encoder, which used to 500.
    @NotBlank(message = "Username is required.")
    String username;

    @NotBlank(message = "Password is required.")
    String password;
}
