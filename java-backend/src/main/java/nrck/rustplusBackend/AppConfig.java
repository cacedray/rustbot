package nrck.rustplusBackend;

import org.springframework.boot.web.client.RestTemplateBuilder;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.client.RestTemplate;

import java.time.Duration;

@Configuration
public class AppConfig {

    /** The header node-bot's control surface authenticates on (see util/controlKey.js). */
    public static final String CONTROL_KEY_HEADER = "X-Bot-Key";

    private final BackendConfig.BotConfig botConfig;

    public AppConfig(BackendConfig.BotConfig botConfig) {
        this.botConfig = botConfig;
    }

    /**
     * Shared by every outbound call: node-bot control, the node-bot dashboard
     * reads, and the bm-gateway proxy.
     *
     * <p>Two things it does that a bare {@code new RestTemplate()} did not:
     *
     * <p><b>Timeouts.</b> There were none, so a hung node-bot held the calling
     * request thread indefinitely. That is what turned one stuck FCM connect into
     * a stalled restore for every remaining tenant behind it — the restore loop is
     * sequential on one thread.
     *
     * <p><b>The control key.</b> Attached only to requests aimed at node-bot's REST
     * base, so the secret is never sent to the bm-gateway (which this same template
     * also talks to) or anywhere else.
     */
    @Bean
    public RestTemplate restTemplate(RestTemplateBuilder builder) {
        RestTemplate restTemplate = builder
                .connectTimeout(Duration.ofSeconds(5))
                .readTimeout(Duration.ofSeconds(15))
                .build();

        String botRestUrl = botConfig.REST_URL();
        String controlKey = botConfig.CONTROL_KEY();
        if (botRestUrl != null && controlKey != null && !controlKey.isBlank()) {
            restTemplate.getInterceptors().add((request, body, execution) -> {
                if (request.getURI().toString().startsWith(botRestUrl)) {
                    request.getHeaders().add(CONTROL_KEY_HEADER, controlKey);
                }
                return execution.execute(request, body);
            });
        }
        return restTemplate;
    }
}
