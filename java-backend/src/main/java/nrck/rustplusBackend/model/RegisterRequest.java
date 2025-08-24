package nrck.rustplusBackend.model;

import lombok.Getter;
import lombok.Setter;

@Getter @Setter
public class RegisterRequest {
    String username;
    String password;
}
