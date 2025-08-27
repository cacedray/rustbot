package nrck.rustplusBackend.model;

import jakarta.validation.constraints.NotNull;
import lombok.Getter;
import lombok.Setter;

@Getter @Setter
public class RegisterRequest {
    @NotNull
    String username;
    @NotNull
    String password;
    @NotNull
    String oneTimeToken;
}
