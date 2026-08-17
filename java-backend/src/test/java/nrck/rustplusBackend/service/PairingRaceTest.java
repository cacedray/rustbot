package nrck.rustplusBackend.service;

import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.RustPlusEventHandler;
import nrck.rustplusBackend.UsrDetails;
import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.ChatLogRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.Authentication;
import org.springframework.web.client.RestTemplate;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.*;

/**
 * Deduping a re-pair is check-then-act: look for a document with this ip:port,
 * mint one if there is none — and nothing in Mongo enforces one document per
 * owner and server. Two pairing pushes arriving together (FCM double-delivery is
 * documented, and tapping "pair" twice in the Companion app does it too) both
 * found nothing and both created a bot: two documents, both running, both with a
 * live Rust+ socket in the SAME team chat, so every announcement and every
 * !command reply doubles. The twin also eats one of the owner's four running
 * slots and one of the game server's five per-IP connection slots until somebody
 * deletes it by hand.
 *
 * <p>The one-per-team guard does not catch it: it is deliberately fail-open and
 * reads the node's live team poll, which a bot started milliseconds ago has not
 * appeared in yet.
 */
class PairingRaceTest {

    private BotRepository botRepository;
    private UserRepository userRepository;
    private RustPlusService service;
    private final List<RustPlusBot> stored = new CopyOnWriteArrayList<>();

    @BeforeEach
    void setUp() {
        botRepository = mock(BotRepository.class);
        userRepository = mock(UserRepository.class);
        RestTemplate restTemplate = mock(RestTemplate.class);

        // A pairing push resolves against whatever documents exist right now.
        when(botRepository.findByOwnerId(anyString())).thenAnswer(i -> new ArrayList<>(stored));
        when(botRepository.save(any(RustPlusBot.class))).thenAnswer(i -> {
            RustPlusBot bot = i.getArgument(0);
            // The real repository writes before the caller's next read, and the
            // race is about the READ having already happened.
            stored.add(bot);
            return bot;
        });
        when(botRepository.findByRunningTrue()).thenReturn(Collections.emptyList());

        User owner = new User();
        owner.setId("owner");
        owner.setUsername("owner");
        when(userRepository.findById("owner")).thenReturn(Optional.of(owner));

        service = new RustPlusService(
                mock(BackendConfig.BotConfig.class),
                restTemplate,
                botRepository,
                userRepository,
                mock(RustPlusEventHandler.class),
                mock(CacheService.class),
                mock(ChatLogRepository.class),
                mock(RestoreExecutor.class),
                mock(MongoTemplate.class),
                mock(BotAccessPolicy.class),
                mock(PresenceService.class),
                mock(org.springframework.context.ApplicationEventPublisher.class));
    }

    private static Authentication serviceAccount() {
        UsrDetails details = new UsrDetails("svc", "server", "x", List.of(), 0, true, "server");
        return new UsernamePasswordAuthenticationToken(details, null, details.getAuthorities());
    }

    private static RustPlusBot pairing() {
        RustPlusBot bot = new RustPlusBot();
        bot.setIp("1.2.3.4");
        bot.setPort("28082");
        bot.setSteam("steam-1");
        bot.setToken("token-1");
        return bot;
    }

    @Test
    void twoPairingPushesForOneServerCreateOneBot() throws Exception {
        int racers = 8;
        CountDownLatch start = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(racers);
        for (int i = 0; i < racers; i++) {
            Thread thread = new Thread(() -> {
                try {
                    start.await();
                    service.createNewBot(serviceAccount(), pairing(), "owner");
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                } finally {
                    done.countDown();
                }
            });
            thread.setDaemon(true);
            thread.start();
        }
        start.countDown();
        assertTrue(done.await(20, TimeUnit.SECONDS), "pairing threads did not finish");

        assertEquals(1, stored.size(),
                "one server, one owner, one bot - a second is a duplicate in the same team chat");
    }

    /** Different servers must still pair concurrently: the lock is per server. */
    @Test
    void pairingTwoDifferentServersStillCreatesTwoBots() throws Exception {
        CountDownLatch done = new CountDownLatch(2);
        for (String port : List.of("28082", "28083")) {
            Thread thread = new Thread(() -> {
                try {
                    RustPlusBot bot = pairing();
                    bot.setPort(port);
                    service.createNewBot(serviceAccount(), bot, "owner");
                } finally {
                    done.countDown();
                }
            });
            thread.setDaemon(true);
            thread.start();
        }
        assertTrue(done.await(20, TimeUnit.SECONDS));

        assertEquals(2, stored.size());
    }
}
