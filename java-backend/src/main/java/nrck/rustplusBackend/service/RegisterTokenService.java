package nrck.rustplusBackend.service;

import nrck.rustplusBackend.Secrets;
import nrck.rustplusBackend.model.RegisterToken;
import nrck.rustplusBackend.repo.RegisterTokenRepository;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.stereotype.Service;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.Date;

@Service
public class RegisterTokenService {

    private final RegisterTokenRepository registerTokenRepository;

    private static final SecureRandom random = new SecureRandom();
    private final String secret;

    public RegisterTokenService(RegisterTokenRepository registerTokenRepository, @Value("${register.secret:}") String secret) {
        this.registerTokenRepository = registerTokenRepository;
        this.secret = Secrets.require("register.secret", "REGISTER_SECRET", secret);
    }

    public String generateToken() throws Exception {
        long expiry = System.currentTimeMillis() + 1000 * 60 * 60 * 24;

        // nonce for uniqueness
        byte[] nonceBytes = new byte[5];
        random.nextBytes(nonceBytes);
        String nonce = Base64.getUrlEncoder().withoutPadding().encodeToString(nonceBytes);

        String payload = nonce + ":" + expiry;

        return nonce + "/" + expiry + "/" + sign(payload);
    }

    // 16 base64url chars = 96 MAC bits (was 8 chars / 48 bits — low enough that
    // an offline forger with the old committed secret era in mind had margin).
    // Codes are minted on demand and expire in 24h, so lengthening the tail
    // only invalidates codes issued before this shipped.
    static final int SIG_CHARS = 16;

    private String sign(String payload) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(secret.getBytes(), "HmacSHA256"));
        byte[] sigBytes = mac.doFinal(payload.getBytes());
        return Base64.getUrlEncoder().withoutPadding().encodeToString(sigBytes).substring(0, SIG_CHARS);
    }

    /**
     * Is this code usable right now? Unspent, well-formed, unexpired, signed by
     * us. Read-only ON PURPOSE: this used to burn the code the moment the
     * signature matched, so anything failing later in the registration — a
     * taken username, or a client that mishandled the success response —
     * consumed it anyway and every retry came back 401.
     */
    public boolean isValid(String token) throws Exception {
        if (token == null) return false;
        if (isSpent(token)) return false;

        String[] parts = token.split("/");
        if (parts.length != 3) return false;

        String nonce = parts[0];
        long expiry;
        try {
            expiry = Long.parseLong(parts[1]);
        } catch (NumberFormatException e) {
            return false;
        }
        String sig = parts[2];

        if (System.currentTimeMillis() > expiry) return false; // expired

        String payload = nonce + ":" + expiry;

        // Constant-time compare: String.equals bails at the first differing
        // char, which turns token validation into a timing oracle for guessing
        // the MAC byte by byte.
        return java.security.MessageDigest.isEqual(
                sig.getBytes(), sign(payload).getBytes());
    }

    /**
     * Spent, by either shape of ledger row.
     *
     * <p>Rows written before the claim-first change carry a generated ObjectId
     * with the code in a {@code token} field; rows written since use the code
     * ITSELF as {@code _id}. Both are checked so a code spent under the old
     * scheme cannot be replayed during the TTL window after a deploy.
     */
    private boolean isSpent(String token) {
        return registerTokenRepository.existsById(token)
                || registerTokenRepository.existsByToken(token);
    }

    /**
     * Take the code, atomically, before doing anything that depends on having
     * it. Returns false if it was invalid, expired, or already spent — including
     * spent one microsecond ago by a concurrent request.
     *
     * <p>The old shape was check-then-act: {@code isValid()} was a pure read at
     * the top of registration and {@code markUsed()} a separate write at the
     * bottom, with account creation in between. Ten concurrent registrations
     * with the same code all passed the read before any of them reached the
     * write, so one invite minted ten accounts — and the per-IP limiter allows
     * exactly ten requests a minute on that path. Invites are the entire access
     * control for the beta.
     *
     * <p>The claim is an INSERT keyed on the code itself. {@code _id} is unique
     * by definition and needs no index to be created, so this is atomic on any
     * database, including one whose indexes were never built. It must be
     * {@code insert}, never {@code save}: save on an existing id is an upsert
     * and would report success to the second caller.
     */
    public boolean claim(String token) throws Exception {
        if (!isValid(token)) return false;

        RegisterToken row = new RegisterToken();
        row.setId(token);
        row.setToken(token);
        row.setExpiresAt(new Date(Long.parseLong(token.split("/")[1])));
        try {
            registerTokenRepository.insert(row);
        } catch (DuplicateKeyException e) {
            return false; // someone else got it in the gap
        }
        return true;
    }

    /**
     * Give a claimed code back, because the registration it was claimed for did
     * not produce an account. Restores the retry behaviour the read-only
     * {@code isValid} was written for: a taken username or a client that
     * mishandled the response must not cost the invite.
     *
     * <p>Deletes by id, so it can only ever remove a row THIS scheme wrote — a
     * legacy spent-code row is untouchable from here.
     */
    public void release(String token) {
        if (token == null) return;
        registerTokenRepository.deleteById(token);
    }

}
