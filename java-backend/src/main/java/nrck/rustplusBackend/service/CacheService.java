package nrck.rustplusBackend.service;

import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.List;

//TODO: BAD CODE STYLE FIX
@Service
public class CacheService {

    private final List<String> runningBots = new ArrayList<>();

    public List<String> getRunningBots() {
        return runningBots;
    }

    public void addRunningBot(String botId) {
        if(!runningBots.contains(botId)) {
            runningBots.add(botId);
        }
    }

    public void removeBot(String botId) {
        runningBots.remove(botId);
    }
}
