package nrck.rustplusBackend.service;

import nrck.rustplusBackend.BotSocketConnection;
import nrck.rustplusBackend.RustPlusEventHandler;
import nrck.rustplusBackend.model.BotStatus;
import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.bson.types.ObjectId;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestTemplate;

import java.util.ArrayList;
import java.util.List;
import java.util.Optional;

@Service
public class RustPlusService {

    private final RestTemplate restTemplate;
    //TODO: Change to localhost on deploy
    //TODO: Make URL ENV VARIABLES
    private final String URL = "http://localhost:2266/bots";

    private final BotRepository botRepository;
    private final UserRepository userRepository;
    private final RustPlusEventHandler rustPlusEventHandler;

    public RustPlusService(RestTemplate restTemplate, BotRepository botRepository, UserRepository userRepository, RustPlusEventHandler rustPlusEventHandler) {
        this.restTemplate = restTemplate;
        this.botRepository = botRepository;
        this.userRepository = userRepository;
        this.rustPlusEventHandler = rustPlusEventHandler;
    }

    public ResponseEntity<String> createNewBot(Authentication auth, RustPlusBot bot) {
        //TODO: Maybe check if bot is correct syntax

        bot.setAllowedUsers(new ArrayList<>());
        bot.setOwnerId(auth.getName());
        bot.setId(new ObjectId().toString());
        botRepository.save(bot);

        userRepository.findByUsername(auth.getName()).ifPresent(user -> {
            user.addSharedBot(bot.getId());
            userRepository.save(user);
        });

        restTemplate.postForObject(URL + "/start", bot, String.class);
        String serverName = setServerName(bot.getId());
        //TODO: HERE ANTOHER WEBSOCKET EVENT INCASE THE ONE TRIGGRED BY BOT IS QUICKER
        return ResponseEntity.ok(serverName);
    }


    public String setServerName(String botId) {
        try {
            Thread.sleep(2000);
            String serverName = restTemplate.getForObject(URL + "/name?botId=" + botId, String.class);
            botRepository.findById(botId).ifPresent(b -> {b.setName(serverName);botRepository.save(b);});
            return  serverName;
        } catch (InterruptedException e) {
            //WHO NEEDS DEBUGGING, THERE ARE NO ERRORS WHEN I PROGRAM
        }
        return "";
    }

    public ResponseEntity<String> startBot(Authentication auth, String botId) {
        if (hasBotAccess(auth, botId)) {
            Optional<RustPlusBot> botOptional = botRepository.findById(botId);
            return botOptional
                    .map(rustPlusBot -> ResponseEntity.ok(
                            restTemplate.postForObject(URL + "/start", rustPlusBot, String.class)))
                    .orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build());
        }
        return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
    }

    public ResponseEntity<String> stopBot(Authentication auth, String botId) {
        if (hasBotAccess(auth, botId)) {
            Optional<RustPlusBot> botOptional = botRepository.findById(botId);
            return botOptional
                    .map(rustPlusBot -> ResponseEntity.ok(
                            restTemplate.postForObject(URL + "/stop?botId=" + rustPlusBot.getId(),"", String.class)))
                    .orElseGet(() -> ResponseEntity.status(HttpStatus.NOT_FOUND).build());
        }
        return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
    }

    public ResponseEntity<String> deleteBot(Authentication auth, String botId) {
        if (isBotOwner(auth, botId)) {
            //TODO: Send stop to js side if running
            botRepository.deleteById(botId);
            return ResponseEntity.ok("success");
        }
        return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
    }

    public ResponseEntity<String> addUserToBot(Authentication auth, String botId, String userId) {
        if (isBotOwner(auth, botId)) {

            RustPlusBot bot = getBot(botId);
            if (bot == null) return ResponseEntity.status(HttpStatus.NOT_FOUND).build();
            User user = getUser(userId);
            if (user == null) return ResponseEntity.status(HttpStatus.NOT_FOUND).build();

            bot.addAllowedUser(userId);
            botRepository.save(bot);
            user.addSharedBot(botId);
            userRepository.save(user);

            //TODO: Trigger Websocket event for the added user if he has an active session

            return ResponseEntity.ok("success");
        }
        return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
    }

    public ResponseEntity<String> removeUserFromBot(Authentication auth, String botId, String userId) {
        if (isBotOwner(auth, botId)) {

            RustPlusBot bot = getBot(botId);
            if (bot == null) return ResponseEntity.status(HttpStatus.NOT_FOUND).build();
            User user = getUser(userId);
            if (user == null) return ResponseEntity.status(HttpStatus.NOT_FOUND).build();

            bot.removeAllowedUser(userId);
            botRepository.save(bot);
            user.removeSharedBot(botId);
            userRepository.save(user);

            //TODO: Trigger Websocket event for the added user if he has an active session

            return ResponseEntity.ok("success");
        }
        return ResponseEntity.status(HttpStatus.FORBIDDEN).build();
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

        return user.getUsername().equals(bot.getOwnerId()) || bot.getAllowedUsers().contains(user.getUsername());
    }

    /*
     * Gets all running bot. ->
     *
     */
    public void handleBotUpdate(List<String> updates) {
        rustPlusEventHandler.getAllConnectedUsers().forEach(username -> {
            System.out.println(username);
            userRepository.findByUsername(username).ifPresent(user -> {
                System.out.println("found user");
                List<BotStatus> bots = new ArrayList<>();
                user.getSharedBots().forEach(botId -> {
                    botRepository.findById(botId).ifPresent(bot -> {
                        bots.add(new BotStatus(bot, updates.contains(botId)));
                    });
                    rustPlusEventHandler.sendStatusUpdateToUser(username, bots);
                });
            });
        });

    }

    public ResponseEntity<?> getAll(Authentication authentication) {
        UserDetails userDetails = (UserDetails) authentication.getPrincipal();
        List<BotStatus> bots = new ArrayList<>();
        List<String> runningBots = new ArrayList<>();
        try {
            runningBots.addAll(restTemplate.getForObject("http://localhost:2266/bots/running", List.class));
        } catch (Exception e) {
            System.out.println("failed getAll");
        }

        userRepository.findByUsername(userDetails.getUsername()).ifPresent(user -> {
            user.getSharedBots().forEach(botId -> {
                botRepository.findById(botId).ifPresent(bot -> {
                    bots.add(new BotStatus(bot, runningBots.contains(bot.getId())));
                });
            });
        });
        return ResponseEntity.ok(bots);

    }
}
