package nrck.rustplusBackend;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.context.annotation.Configuration;

@Configuration
public class BackendConfig {

    @ConfigurationProperties(prefix = "bot-config")
    public record BotConfig(String REST_URL, String WS_URL){}

}
