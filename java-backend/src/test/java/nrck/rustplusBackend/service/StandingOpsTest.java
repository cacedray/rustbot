package nrck.rustplusBackend.service;

import nrck.rustplusBackend.BackendConfig;
import nrck.rustplusBackend.RustPlusEventHandler;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.BotRepository;
import nrck.rustplusBackend.repo.ChatLogRepository;
import nrck.rustplusBackend.repo.UserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;
import org.springframework.web.client.RestTemplate;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.*;

/**
 * The four standing-list ops (friends & roles). The IMPLICATIONS are the
 * contract chat promises: !officer also trusts, !untrust drops the officer
 * flag too, !unofficer leaves trust in place — and every write is field-scoped
 * on the user document (the same no-clobber rule as the bot writes).
 */
class StandingOpsTest {

    private MongoTemplate mongoTemplate;
    private RustPlusService service;

    @BeforeEach
    void setUp() {
        mongoTemplate = mock(MongoTemplate.class);
        service = new RustPlusService(
                mock(BackendConfig.BotConfig.class),
                mock(RestTemplate.class),
                mock(BotRepository.class),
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

    private String capturedUpdate() {
        ArgumentCaptor<Update> update = ArgumentCaptor.forClass(Update.class);
        verify(mongoTemplate).updateFirst(any(Query.class), update.capture(), eq(User.class));
        return update.getValue().toString();
    }

    @Test
    void trustAddsToTheTrustedSetAndRemembersTheName() {
        assertTrue(service.applyStandingOp("owner", "trust", "765X", "Rando"));
        String update = capturedUpdate();
        assertTrue(update.contains("$addToSet"));
        assertTrue(update.contains("trustedSteamIds"));
        assertTrue(update.contains("standingNames.765X"));
        assertFalse(update.contains("officerSteamIds"));
    }

    @Test
    void officerImpliesTrusted() {
        assertTrue(service.applyStandingOp("owner", "officer", "765X", "Olga"));
        String update = capturedUpdate();
        assertTrue(update.contains("officerSteamIds"));
        assertTrue(update.contains("trustedSteamIds"));
    }

    @Test
    void untrustDropsBothFlagsAndTheName() {
        assertTrue(service.applyStandingOp("owner", "untrust", "765X", null));
        String update = capturedUpdate();
        assertTrue(update.contains("$pull"));
        assertTrue(update.contains("trustedSteamIds"));
        assertTrue(update.contains("officerSteamIds"));
        assertTrue(update.contains("$unset"));
    }

    @Test
    void unofficerLeavesTrustAlone() {
        assertTrue(service.applyStandingOp("owner", "unofficer", "765X", null));
        String update = capturedUpdate();
        assertTrue(update.contains("officerSteamIds"));
        assertFalse(update.contains("trustedSteamIds"));
    }

    @Test
    void unknownOpsAndEmptyIdsAreRefusedWithoutAWrite() {
        assertFalse(service.applyStandingOp("owner", "promote", "765X", null));
        assertFalse(service.applyStandingOp("owner", "trust", "", null));
        assertFalse(service.applyStandingOp("owner", null, "765X", null));
        verify(mongoTemplate, never()).updateFirst(any(Query.class), any(Update.class), eq(User.class));
    }
}
