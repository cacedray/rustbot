package nrck.rustplusBackend.service;

import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.UsrDetails;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestTemplate;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * The backend's whole part in the camera page (docs/camera.md section 3): decide
 * whether this user may use this bot's camera, and ask node-bot for a one-time
 * ticket the browser then opens its own websocket with. No camera data passes
 * through here and nothing is stored.
 *
 * <p>The ticket body carries the bot owner's account token. Neither it nor the
 * body is ever logged.
 */
@Service
public class CameraService {

    private static final Logger log = LoggerFactory.getLogger(CameraService.class);

    private final BackendConfig.BotConfig botConfig;
    private final RestTemplate restTemplate;
    private final RustPlusService rustPlusService;

    public CameraService(BackendConfig.BotConfig botConfig, RestTemplate restTemplate, RustPlusService rustPlusService) {
        this.botConfig = botConfig;
        this.restTemplate = restTemplate;
        this.rustPlusService = rustPlusService;
    }

    /**
     * 200 with node's {@code {ticket, expiresInMs}}; 403 for no access and for an
     * unknown bot alike (like every dashboard endpoint); 502 when node-bot fails.
     */
    public ResponseEntity<String> ticket(Authentication auth, String botId) {
        return rustPlusService.accessibleBot(auth, botId).map(bot -> {
            Map<String, Object> body = new LinkedHashMap<>();
            body.put("botId", bot.getId());
            body.put("user", ((UsrDetails) auth.getPrincipal()).getUsername());
            body.putAll(rustPlusService.cameraIdentity(bot));
            try {
                String answer = restTemplate.postForObject(
                        botConfig.REST_URL() + "/camera/ticket", body, String.class);
                return ResponseEntity.ok().contentType(MediaType.APPLICATION_JSON).body(answer);
            } catch (Exception e) {
                // Status/class only: an exception message can echo the request.
                log.warn("camera ticket from node-bot failed for bot {}: {}", botId, e.getClass().getSimpleName());
                return ResponseEntity.status(HttpStatus.BAD_GATEWAY)
                        .contentType(MediaType.APPLICATION_JSON)
                        .body("{\"error\":\"node-bot unreachable\"}");
            }
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.FORBIDDEN).build());
    }
}
