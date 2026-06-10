package nrck.rustplusBackend.service;

import lombok.Getter;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.List;

//TODO: BAD CODE STYLE FIX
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

    public void addFcmUser(String userId) {
        if(!runningBots.contains(userId)) {
            runningBots.add(userId);
        }
    }

    public void removeFcmUser(String userId) {
        runningBots.remove(userId);
    }
}
