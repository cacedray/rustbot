package nrck.rustplusBackend.model;

import lombok.AllArgsConstructor;
import lombok.Getter;
import lombok.Setter;

@Getter @Setter
@AllArgsConstructor
public class RustPlusBot {

    String name;
    String ip;
    String port;
    String steam;
    String token;

}
