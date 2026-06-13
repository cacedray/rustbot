package nrck.rustplusBackend.controller;

import nrck.rustplusBackend.UsrDetails;
import nrck.rustplusBackend.model.DiscordPair;
import nrck.rustplusBackend.service.DiscordService;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/discord")
public class DiscordController {

    private final DiscordService discordService;

    public DiscordController(DiscordService discordService) {
        this.discordService = discordService;
    }

    // Dashboard: issue a one-time pairing token for the logged-in user.
    @PostMapping("/pairToken")
    public ResponseEntity<String> issuePairToken(Authentication authentication) {
        UsrDetails details = (UsrDetails) authentication.getPrincipal();
        return discordService.issuePairToken(details.usrId());
    }

    // node-bot: !pair <token> — consume the token and link this Discord id to its user.
    @PostMapping("/pair")
    public ResponseEntity<String> pair(@RequestParam String token, @RequestParam String discordId) {
        return discordService.pairWithToken(token, discordId);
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
