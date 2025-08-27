package nrck.rustplusBackend.service;

import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestTemplate;

import java.util.Optional;

@Service
public class RustPlusService {

    private final RestTemplate restTemplate;
    //TODO: Change to localhost on deploy
    //TODO: Make URL ENV VARIABLES
    private final String URL = "http://home.example.net:2266/bots";

    private final BotRepository botRepository;
    private final UserRepository userRepository;

    public RustPlusService(RestTemplate restTemplate, BotRepository botRepository, UserRepository userRepository) {
        this.restTemplate = restTemplate;
        this.botRepository = botRepository;
        this.userRepository = userRepository;
    }

    public String createNewBot(Authentication auth, RustPlusBot bot) {
        //TODO: Maybe check if bot is correct syntax
        botRepository.save(bot);
        return "success";
    }

    public String startBot(Authentication auth, String botId) {
        if (hasBotAccess(auth, botId)) {
            Optional<RustPlusBot> botOptional = botRepository.findById(botId);
            if (botOptional.isEmpty()) return "Not found";

            return restTemplate.postForObject(URL + "/start", botOptional.get(), String.class);
        }
        return "Forbidden";
    }

    public String stopBot(Authentication auth, String botId) {
        if (hasBotAccess(auth, botId)) {
            Optional<RustPlusBot> botOptional = botRepository.findById(botId);
            if (botOptional.isEmpty()) return "Not found";

            return restTemplate.postForObject(URL + "/stop", botOptional.get(), String.class);
        }
        return "Forbidden";
    }

    public String deleteBot(Authentication auth, String botId) {
        if (isBotOwner(auth, botId)) {
            //TODO: Send stop to js side if running
            botRepository.deleteById(botId);
        }
        return "Forbidden";
    }

    public String addUserToBot(Authentication auth, String botId, String userId) {
        if (isBotOwner(auth, botId)) {

            RustPlusBot bot = getBot(botId);
            if (bot == null) return "Bot not found";
            User user = getUser(userId);
            if (user == null) return "User not found";

            bot.addAllowedUser(userId);
            botRepository.save(bot);
            user.addSharedBot(botId);
            userRepository.save(user);

            //TODO: Trigger Websocket event for the added user if he has an active session

            return "success";
        }
        return "Forbidden";
    }

    public String removeUserFromBot(Authentication auth, String botId, String userId) {
        if (isBotOwner(auth, botId)) {

            RustPlusBot bot = getBot(botId);
            if (bot == null) return "Bot not found";
            User user = getUser(userId);
            if (user == null) return "User not found";

            bot.removeAllowedUser(userId);
            botRepository.save(bot);
            user.removeSharedBot(botId);
            userRepository.save(user);

            //TODO: Trigger Websocket event for the added user if he has an active session

            return "success";
        }
        return "Forbidden";
    }

    //Only use if permissions checked
    private User getUser(String userId) {
        Optional<User> userOpt = userRepository.findById(userId);
        return userOpt.orElse(null);
    }
    private RustPlusBot getBot(String botId) {
        Optional<RustPlusBot> botOpt = botRepository.findById(botId);
        return botOpt.orElse(null);
    }

    private boolean isBotOwner(Authentication auth, String botId) {
        UserDetails userDetails = (UserDetails) auth.getPrincipal();

        Optional<User> userOpt = userRepository.findByUsername(userDetails.getUsername());
        if (userOpt.isEmpty()) {
            System.out.println("User not found");
            return false;
        }

        Optional<RustPlusBot> botOpt = botRepository.findById(botId);
        if (botOpt.isEmpty()) {
            System.out.println("Bot not found");
            return false;
        }

        return botOpt.get().getOwnerId().equals(userOpt.get().getId());
    }

    private boolean hasBotAccess(Authentication auth, String botId) {
        UserDetails userDetails = (UserDetails) auth.getPrincipal();

        Optional<RustPlusBot> botOpt = botRepository.findById(botId);
        if (botOpt.isEmpty()) {
            System.out.println("Bot not found");
            return false;
        }

        Optional<User> userOpt = userRepository.findByUsername(userDetails.getUsername());
        if (userOpt.isEmpty()) {
            System.out.println("User not found");
            return false;
        }

        RustPlusBot bot = botOpt.get();
        User user = userOpt.get();

        return user.getId().equals(bot.getOwnerId()) || bot.getAllowedUsers().contains(user.getId());
    }


}
