package nrck.rustplusBackend;

import io.jsonwebtoken.Claims;
import io.jsonwebtoken.JwtException;
import io.jsonwebtoken.Jwts;
import io.jsonwebtoken.SignatureAlgorithm;
import io.jsonwebtoken.security.Keys;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.security.Key;
import java.util.Date;
import java.util.HashMap;
import java.util.Map;
import java.util.function.Function;

@Service
public class JwtService {

    private final Key signingKey;

    public JwtService(@Value("${jwt.secret:}") String secret) {
        String key = Secrets.require("jwt.secret", "JWT_SECRET", secret);
        this.signingKey = Keys.hmacShaKeyFor(key.getBytes(StandardCharsets.UTF_8));
    }

    private Key getSigningKey() {
        return signingKey;
    }

    // 1. Extract username from token
    public String extractUsername(String token) {
        return extractClaim(token, Claims::getSubject);
    }

    // 2. Extract any claim using a function
    public <T> T extractClaim(String token, Function<Claims, T> claimsResolver) {
        final Claims claims = extractAllClaims(token);
        return claimsResolver.apply(claims);
    }

    private Claims extractAllClaims(String token) {
        return Jwts.parserBuilder()
                .setSigningKey(getSigningKey())
                .build()
                .parseClaimsJws(token)
                .getBody();
    }

    /**
     * Claim carrying the account's token version at minting time. Comparing it
     * against the account's current version on every request is what makes a
     * stateless JWT revocable — see {@link #isTokenValid}.
     */
    public static final String TOKEN_VERSION_CLAIM = "tv";

    // 3. Generate token
    public String generateToken(UserDetails userDetails) {
        Map<String, Object> claims = new HashMap<>();
        if (userDetails instanceof UsrDetails details) {
            claims.put(TOKEN_VERSION_CLAIM, details.tokenVersion());
        }
        return generateToken(claims, userDetails);
    }

    public String generateToken(Map<String, Object> extraClaims, UserDetails userDetails) {
        // Subject = the account's PRINCIPAL: steamId for Steam-linked accounts,
        // username otherwise. CustomUserDetailsService resolves either back to
        // the same user, so both kinds of subject authenticate identically.
        String subject = userDetails instanceof UsrDetails details
                ? details.principal()
                : userDetails.getUsername();
        return Jwts.builder()
                .setClaims(extraClaims)
                .setSubject(subject)
                .setIssuedAt(new Date(System.currentTimeMillis()))
                .setExpiration(new Date(System.currentTimeMillis() + 1000L * 60 * 60 * 24)) // 24h
                .signWith(getSigningKey(), SignatureAlgorithm.HS256)
                .compact();
    }

    /**
     * Short-lived, single-purpose token (e.g. the Steam registration ticket).
     * Carries NO token-version claim on purpose: {@link #isTokenValid} requires
     * one for real accounts, so a purpose ticket can never pass as a session
     * token no matter where it leaks.
     */
    public String generatePurposeToken(Map<String, Object> claims, String subject, long ttlMs) {
        return Jwts.builder()
                .setClaims(claims)
                .setSubject(subject)
                .setIssuedAt(new Date(System.currentTimeMillis()))
                .setExpiration(new Date(System.currentTimeMillis() + ttlMs))
                .signWith(getSigningKey(), SignatureAlgorithm.HS256)
                .compact();
    }

    /** Parse + verify signature/expiry; null instead of an exception on any failure. */
    public Claims tryParseClaims(String token) {
        try {
            return extractAllClaims(token);
        } catch (JwtException | IllegalArgumentException ex) {
            return null;
        }
    }

    /**
     * 4. Validate token — signature, subject, expiry, account state and token
     * version, in one parse.
     *
     * <p>The version check is the revocation mechanism: bumping
     * {@code User.tokenVersion} makes every token already in the wild stale on its
     * next use, without any server-side session store. Absent claim means the
     * token predates the mechanism, and is rejected — this is what logs everyone
     * out exactly once when this ships.
     */
    public boolean isTokenValid(String token, UserDetails userDetails) {
        try {
            final Claims claims = extractAllClaims(token);

            // Subject must match the account's principal (steamId or username —
            // whatever generateToken minted for it).
            String expectedSubject = userDetails instanceof UsrDetails details
                    ? details.principal()
                    : userDetails.getUsername();
            if (!expectedSubject.equals(claims.getSubject())) return false;

            Date expiration = claims.getExpiration();
            if (expiration == null || expiration.before(new Date())) return false;

            // A disabled account's existing tokens stop working immediately, so a
            // ban does not wait out the token's remaining lifetime.
            if (!userDetails.isEnabled()) return false;

            if (userDetails instanceof UsrDetails details) {
                Integer version = claims.get(TOKEN_VERSION_CLAIM, Integer.class);
                return version != null && version == details.tokenVersion();
            }
            return true;
        } catch (JwtException | IllegalArgumentException ex) {
            return false;
        }
    }

}
