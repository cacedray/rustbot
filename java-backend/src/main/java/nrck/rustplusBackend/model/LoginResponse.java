package nrck.rustplusBackend.model;

import lombok.AllArgsConstructor;
import lombok.Getter;
import lombok.Setter;

import java.util.List;

@AllArgsConstructor
@Getter @Setter
public class LoginResponse {

    String token;
    String username;
    List<BotData> bots;
    List<String> permissions;

}
