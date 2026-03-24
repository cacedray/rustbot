package nrck.rustplusBackend.controller;

import nrck.rustplusBackend.model.DiscordPair;
import nrck.rustplusBackend.service.DiscordService;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/discord")
public class DiscordController {

    private final DiscordService discordService;

    public DiscordController(DiscordService discordService) {
        this.discordService = discordService;
    }

    @PostMapping("/pairAccount")
    public ResponseEntity<String> pairAccount(@RequestBody DiscordPair discordPair) {
        return discordService.pairAccount(discordPair.getUsername(), discordPair.getDiscordId());
    }

    @GetMapping("/getIdByName")
    public ResponseEntity<String> getBotIdByName(@RequestParam String serverName, @RequestParam String discordId) {
        return discordService.getBotIdByName(serverName, discordId);
    }
}
