package nrck.rustplusBackend.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.RustPlusEventHandler;
import nrck.rustplusBackend.UsrDetails;
import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.ChatLogRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.web.client.RestTemplate;

import java.util.List;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.*;

/**
 * Binding a Discord channel decides where a team's raid alerts go and whose
 * in-game chat that channel is typed into — and this endpoint DETACHES the
 * channel from whoever held it first. As an authenticated-user endpoint that was
 * a one-request cross-tenant steal: name any channel id and its owner's binding
 * is nulled in Mongo while yours takes over, with no notice to them.
 *
 * <p>Only node-bot's !bind can know the caller controls the channel, because it
 * has proof the command was typed there by someone holding Manage Channels.
 */
class DiscordChannelBindingTest {

    private BotRepository botRepository;
    private MongoTemplate mongoTemplate;
    private RustPlusService service;

    @BeforeEach
    void setUp() {
        botRepository = mock(BotRepository.class);
        mongoTemplate = mock(MongoTemplate.class);
        service = new RustPlusService(
                mock(BackendConfig.BotConfig.class),
                mock(RestTemplate.class),
                botRepository,
                mock(UserRepository.class),
                mock(RustPlusEventHandler.class),
                mock(CacheService.class),
                mock(ChatLogRepository.class),
                mock(RestoreExecutor.class),
                mongoTemplate,
                mock(BotAccessPolicy.class),
                mock(PresenceService.class),
                mock(org.springframework.context.ApplicationEventPublisher.class));
    }

    private static Authentication auth(String username, String userId, String... authorities) {
        UsrDetails details = new UsrDetails(userId, username, "x",
                List.of(authorities).stream().map(SimpleGrantedAuthority::new).toList(),
                0, true, username);
        return new UsernamePasswordAuthenticationToken(details, null, details.getAuthorities());
    }

    private RustPlusBot bot(String id, String ownerId) {
        RustPlusBot bot = new RustPlusBot();
        bot.setId(id);
        bot.setOwnerId(ownerId);
        when(botRepository.findById(id)).thenReturn(Optional.of(bot));
        return bot;
    }

    @Test
    void anOrdinaryUserCannotBindAChannelEvenToTheirOwnBot() {
        bot("mine", "mallory");

        ResponseEntity<String> response =
                service.addDiscordChannel(auth("mallory", "mallory"), "mine", "victim-channel");

        assertEquals(HttpStatus.FORBIDDEN, response.getStatusCode());
        verifyNoInteractions(mongoTemplate);
    }

    /** Admin is not an exception: nothing about being an admin proves you hold that channel. */
    @Test
    void anAdminCannotEither() {
        bot("mine", "mallory");

        ResponseEntity<String> response =
                service.addDiscordChannel(auth("nils", "nils", "admin"), "mine", "victim-channel");

        assertEquals(HttpStatus.FORBIDDEN, response.getStatusCode());
        verifyNoInteractions(mongoTemplate);
    }

    @Test
    void theServiceAccountStillBinds() {
        RustPlusBot target = bot("mine", "mallory");
        when(botRepository.findByDiscordChannelId("c1")).thenReturn(List.of());

        ResponseEntity<String> response =
                service.addDiscordChannel(auth("server", "svc"), "mine", "c1");

        assertEquals(HttpStatus.OK, response.getStatusCode());
        assertEquals("c1", target.getDiscordChannelId());
        // Field-scoped, not a whole-document save: this document is written by
        // the node while the bot runs.
        verify(mongoTemplate).updateFirst(any(Query.class), any(Update.class), eq(RustPlusBot.class));
    }

    /** One channel, one bot: the incumbent is still detached, so !switch keeps working. */
    @Test
    void bindingDetachesTheIncumbent() {
        RustPlusBot target = bot("mine", "mallory");
        RustPlusBot incumbent = new RustPlusBot();
        incumbent.setId("theirs");
        incumbent.setDiscordChannelId("c1");
        when(botRepository.findByDiscordChannelId("c1")).thenReturn(List.of(incumbent));

        service.addDiscordChannel(auth("server", "svc"), "mine", "c1");

        assertNull(incumbent.getDiscordChannelId());
        assertEquals("c1", target.getDiscordChannelId());
    }

    /**
     * The second vector for the same primitive: discordChannelId was the only
     * binding field on the document a client could set, so POST /bots/new with it
     * in the body bound a stranger's channel with no !bind at all.
     */
    @Test
    void aRequestBodyCannotSetTheBinding() throws Exception {
        RustPlusBot parsed = new ObjectMapper().readValue(
                "{\"ip\":\"1.2.3.4\",\"port\":\"28082\",\"discordChannelId\":\"victim-channel\"}",
                RustPlusBot.class);

        assertEquals("1.2.3.4", parsed.getIp());
        assertNull(parsed.getDiscordChannelId());
    }

    /** It still has to go OUT: startBot() posts the whole document to the node. */
    @Test
    void theBindingIsStillSerialisedToTheNode() throws Exception {
        RustPlusBot bot = new RustPlusBot();
        bot.setDiscordChannelId("c1");

        assertTrue(new ObjectMapper().writeValueAsString(bot).contains("\"discordChannelId\":\"c1\""));
    }
}
