package nrck.rustplusBackend.service;

import nrck.rustplusBackend.Secrets;
import nrck.rustplusBackend.model.RegisterToken;
import nrck.rustplusBackend.repo.RegisterTokenRepository;
import org.springframework.beans.factory.annotation.Value;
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
        if (registerTokenRepository.existsByToken(token)) return false; // already spent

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
        // char, which turns /user/testToken into a timing oracle for guessing
        // the MAC byte by byte.
        return java.security.MessageDigest.isEqual(
                sig.getBytes(), sign(payload).getBytes());
    }

    /**
     * Spend the code — call this only once the account actually exists.
     * Idempotent: re-recording a spent code is a no-op.
     */
    public void markUsed(String token) {
        if (token == null || registerTokenRepository.existsByToken(token)) return;
        String[] parts = token.split("/");
        long expiry;
        try {
            expiry = Long.parseLong(parts[1]);
        } catch (RuntimeException e) {
            return; // never reached for a token that passed isValid
        }
        RegisterToken regToken = new RegisterToken();
        regToken.setToken(token);
        regToken.setExpiresAt(new Date(expiry));
        registerTokenRepository.save(regToken);
    }


}
