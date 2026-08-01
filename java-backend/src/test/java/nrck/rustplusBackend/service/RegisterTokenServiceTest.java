package nrck.rustplusBackend.service;

import nrck.rustplusBackend.model.RegisterToken;
import nrck.rustplusBackend.repo.RegisterTokenRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DuplicateKeyException;

import java.util.HashSet;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.*;

/**
 * An invite code is the entire access control for the beta, and spending it used
 * to be check-then-act: a read at the top of registration, the write at the
 * bottom, account creation in between. Concurrent requests holding one code all
 * passed the read before any reached the write — and the per-IP limiter allows
 * exactly ten a minute on that path.
 */
class RegisterTokenServiceTest {

    private static final String SECRET = "test-only-register-secret-that-is-long-enough-to-pass";

    private Set<String> ledger;
    private RegisterTokenRepository repository;
    private RegisterTokenService service;

    @BeforeEach
    void setUp() {
        ledger = new HashSet<>();
        repository = mock(RegisterTokenRepository.class);
        when(repository.existsById(anyString())).thenAnswer(i -> ledger.contains(i.<String>getArgument(0)));
        when(repository.existsByToken(anyString())).thenReturn(false);
        when(repository.insert(any(RegisterToken.class))).thenAnswer(i -> {
            RegisterToken row = i.getArgument(0);
            if (!ledger.add(row.getId())) throw new DuplicateKeyException("_id");
            return row;
        });
        doAnswer(i -> ledger.remove(i.<String>getArgument(0))).when(repository).deleteById(anyString());
        service = new RegisterTokenService(repository, SECRET);
    }

    @Test
    void aCodeCanBeClaimedExactlyOnce() throws Exception {
        String code = service.generateToken();

        assertTrue(service.claim(code));
        assertFalse(service.claim(code));
        assertFalse(service.claim(code));
    }

    /**
     * The race itself: both callers pass the "is it spent" read (nothing is in
     * the ledger yet as far as they can see) and both go on to insert. The
     * second insert is what has to lose, and it does — _id is unique by
     * definition, so this holds even on a database whose indexes were never
     * built.
     */
    @Test
    void theSecondWriterLosesEvenWhenBothPassTheReadFirst() throws Exception {
        String code = service.generateToken();
        when(repository.existsById(anyString())).thenReturn(false);

        assertTrue(service.claim(code));
        assertFalse(service.claim(code));
    }

    @Test
    void aReleasedCodeWorksAgain() throws Exception {
        String code = service.generateToken();
        assertTrue(service.claim(code));

        service.release(code);

        assertTrue(service.claim(code), "a registration that failed must not cost the invite");
    }

    @Test
    void releaseCannotTouchACodeSpentUnderTheOldScheme() throws Exception {
        String code = service.generateToken();
        // Legacy row: generated ObjectId, code in the token field.
        when(repository.existsByToken(code)).thenReturn(true);

        service.release(code);

        assertFalse(service.isValid(code));
        assertFalse(service.claim(code));
    }

    @Test
    void aForgedCodeIsRefusedWithoutTouchingTheLedger() throws Exception {
        String code = service.generateToken();
        String forged = code.substring(0, code.length() - 1) + (code.endsWith("A") ? "B" : "A");

        assertFalse(service.claim(forged));
        assertTrue(ledger.isEmpty());
    }

    @Test
    void anExpiredCodeIsRefused() throws Exception {
        // nonce/expiry/signature, with an expiry in the past. The signature is
        // irrelevant: expiry is checked before it.
        assertFalse(service.claim("abcde/1/AAAAAAAAAAAAAAAA"));
        assertFalse(service.claim(null));
    }

    @Test
    void claimingWritesTheCodeAsTheDocumentIdSoUniquenessIsFree() throws Exception {
        String code = service.generateToken();

        assertTrue(service.claim(code));

        verify(repository).insert(argThat((RegisterToken row) ->
                code.equals(row.getId()) && code.equals(row.getToken()) && row.getExpiresAt() != null));
        verify(repository, never()).save(any());
    }
}
