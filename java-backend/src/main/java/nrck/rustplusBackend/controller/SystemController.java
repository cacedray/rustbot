package nrck.rustplusBackend.controller;

import nrck.rustplusBackend.RustPlusAppWebsocketConnector;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

@RestController
@RequestMapping("/system")
public class SystemController {

    private final RustPlusAppWebsocketConnector connector;

    public SystemController(RustPlusAppWebsocketConnector connector) {
        this.connector = connector;
    }

    /** Whether the node-bot runtime is currently connected to the backend. */
    @GetMapping("/status")
    public ResponseEntity<Map<String, Boolean>> status() {
        return ResponseEntity.ok(Map.of("botAppRunning", connector.isConnected()));
    }
}
