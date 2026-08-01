package nrck.rustplusBackend.service;

import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Which bots are running and which users hold an FCM listener, in memory.
 *
 * <p>These were plain {@code ArrayList}s, mutated from concurrent request
 * threads (every start, stop, pairing and listener toggle) and iterated by the
 * restore paths and the status fan-out. That is unsynchronised access to a
 * non-thread-safe collection: interleaved growth can lose a write outright, and
 * iterating one while another thread adds throws
 * {@code ConcurrentModificationException} — which, from the restore pass, means a
 * bot silently not coming back. Sets also express the intent better: both were
 * already being used as sets, by way of a linear {@code contains} on every add.
 *
 * <p>Getters return a copy. Handing out the live collection let callers iterate
 * it outside any guarantee, which is the same bug wearing a getter.
 */
@Service
public class CacheService {

    private final Set<String> runningBots = ConcurrentHashMap.newKeySet();
    private final Set<String> runningFcmUsers = ConcurrentHashMap.newKeySet();

    public List<String> getRunningBots() {
        return new ArrayList<>(runningBots);
    }

    public List<String> getRunningFcmUsers() {
        return new ArrayList<>(runningFcmUsers);
    }

    public void addRunningBot(String botId) {
        runningBots.add(botId);
    }

    public void removeBot(String botId) {
        runningBots.remove(botId);
    }

    // These used to write into runningBots — FCM users leaked into the
    // running-bot set (and were re-"started" as bots on reconnect).
    public void addFcmUser(String userId) {
        runningFcmUsers.add(userId);
    }

    public void removeFcmUser(String userId) {
        runningFcmUsers.remove(userId);
    }
}
