package nrck.rustplusBackend.service;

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

    public RegisterTokenService(RegisterTokenRepository registerTokenRepository, @Value("${register.secret}") String secret) {
        this.registerTokenRepository = registerTokenRepository;
        this.secret = secret;
    }

    public String generateToken() throws Exception {
        long expiry = System.currentTimeMillis() + 1000 * 60 * 60 * 24;

        // nonce for uniqueness
        byte[] nonceBytes = new byte[5];
        random.nextBytes(nonceBytes);
        String nonce = Base64.getUrlEncoder().withoutPadding().encodeToString(nonceBytes);

        String payload = nonce + ":" + expiry;

        // sign with HMAC-SHA256
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(secret.getBytes(), "HmacSHA256"));
        byte[] sigBytes = mac.doFinal(payload.getBytes());

        // only take first 5 bytes of signature (short, but still secure for this use)
        String sig = Base64.getUrlEncoder().withoutPadding().encodeToString(sigBytes).substring(0, 8);

        return nonce + "/" + expiry + "/" + sig;
    }

    public boolean validateToken(String token) throws Exception {
        if (registerTokenRepository.existsByToken(token)) return false;

        String[] parts = token.split("/");
        if (parts.length != 3) return false;

        String nonce = parts[0];
        long expiry = Long.parseLong(parts[1]);
        String sig = parts[2];

        if (System.currentTimeMillis() > expiry) return false; // expired

        String payload = nonce + ":" + expiry;

        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(secret.getBytes(), "HmacSHA256"));
        String expectedSig = Base64.getUrlEncoder().withoutPadding()
                .encodeToString(mac.doFinal(payload.getBytes()))
                .substring(0, 8);

        if (sig.equals(expectedSig)) {
            RegisterToken regToken = new RegisterToken();
            regToken.setToken(token);
            regToken.setExpiresAt(new Date(expiry));
            registerTokenRepository.save(regToken);
            return true;
        }
        return false;
    }


}
