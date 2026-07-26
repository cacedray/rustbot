package nrck.rustplusBackend;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.context.annotation.Configuration;

@Configuration
public class BackendConfig {

    // CONTROL_KEY is the shared secret node-bot's REST + status-websocket
    // surfaces authenticate on. Both sides must hold the same value; see
    // node-bot/util/controlKey.js.
    @ConfigurationProperties(prefix = "bot-config")
    public record BotConfig(String REST_URL, String WS_URL, String CONTROL_KEY){}

}
