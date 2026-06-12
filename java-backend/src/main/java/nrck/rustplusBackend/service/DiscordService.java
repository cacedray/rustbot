package nrck.rustplusBackend.service;

import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Service;

import java.util.stream.Stream;

@Service
public class DiscordService {

    private final UserRepository userRepository;
    private final BotRepository botRepository;

    public DiscordService(UserRepository userRepository, BotRepository botRepository) {
        this.userRepository = userRepository;
        this.botRepository = botRepository;
    }

    //TODO: Change Username to a generated token for security
    public ResponseEntity<String> pairAccount(String username, String discordUser) {
        return this.userRepository.findByUsername(username).map(user -> {
            user.setDiscordId(discordUser);
            userRepository.save(user);
            return ResponseEntity.ok(user.getUsername());
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build());
    }

    //TODO: this fine for now but could expend to name and ip search at once
    public ResponseEntity<String> getBotIdByName(String serverName, String discordId) {
        return userRepository.findByDiscordId(discordId).map(user -> {
            String botId = Stream.concat(
                            botRepository.findByOwnerId(user.getId()).stream(),
                            botRepository.findByAllowedUsersContaining(user.getId()).stream())
                    .filter(bot -> serverName.equals(bot.getName()))
                    .map(RustPlusBot::getId)
                    .findFirst()
                    .orElse(null);
            return ResponseEntity.ok(botId);
        }).orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build());
    }
}
