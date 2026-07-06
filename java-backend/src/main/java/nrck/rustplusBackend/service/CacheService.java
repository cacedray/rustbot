package nrck.rustplusBackend.service;

import lombok.Getter;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.List;

@Service
public class CacheService {

    @Getter
    private final List<String> runningBots = new ArrayList<>();
    @Getter
    private final List<String> runningFcmUsers = new ArrayList<>();

    public void addRunningBot(String botId) {
        if(!runningBots.contains(botId)) {
            runningBots.add(botId);
        }
    }

    public void removeBot(String botId) {
        runningBots.remove(botId);
    }

    // These used to write into runningBots — FCM users leaked into the
    // running-bot set (and were re-"started" as bots on reconnect).
    public void addFcmUser(String userId) {
        if(!runningFcmUsers.contains(userId)) {
            runningFcmUsers.add(userId);
        }
    }

    public void removeFcmUser(String userId) {
        runningFcmUsers.remove(userId);
    }
}
