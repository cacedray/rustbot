package nrck.rustplusBackend.service;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Hand-rolled Steam OpenID 2.0 (the "Sign in through Steam" flow).
 *
 * <p>Hand-rolled on purpose: Steam never moved past OpenID 2.0 and Spring
 * Security dropped OpenID 2.0 support in 5.x, so there is no maintained
 * library path — but the protocol surface we need is tiny: one redirect out,
 * one {@code check_authentication} POST back to Steam to verify the assertion,
 * and the SteamID64 parsed out of {@code openid.claimed_id}. No API key, no
 * app registration, no scopes — Steam's OpenID endpoint is open.
 *
 * <p>The persona (display) name is fetched separately from the public profile
 * XML endpoint (also keyless). Best-effort: a null persona never blocks login.
 */
@Service
public class SteamAuthService {

    private static final Logger log = LoggerFactory.getLogger(SteamAuthService.class);

    public static final String STEAM_OPENID_ENDPOINT = "https://steamcommunity.com/openid/login";
    private static final Pattern CLAIMED_ID =
            Pattern.compile("^https?://steamcommunity\\.com/openid/id/(\\d{17})$");
    private static final Pattern PERSONA_XML =
            Pattern.compile("<steamID><!\\[CDATA\\[(.*?)]]></steamID>", Pattern.DOTALL);

    /**
     * Which web origins may start/finish the flow. The SPA passes its own
     * {@code window.location.origin} and Steam bounces the browser back to it,
     * so an unvalidated origin would let a crafted link deliver a session
     * token to an attacker's page. Default: localhost, raw IPs (LAN), bare
     * single-label hostnames (LAN), and the deployed domains — anything else
     * needs STEAM_ALLOWED_ORIGIN_REGEX.
     */
    private final Pattern allowedOrigin;

    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .followRedirects(HttpClient.Redirect.NORMAL)
            .build();

    public SteamAuthService(
            @Value("${steam.allowed-origin-regex:^https?://(localhost|127\\.0\\.0\\.1|\\d{1,3}(\\.\\d{1,3}){3}|[A-Za-z0-9-]+|rustbot\\.ccdray\\.com|home\\.example\\.net)(:\\d+)?$}")
            String allowedOriginRegex) {
        this.allowedOrigin = Pattern.compile(allowedOriginRegex);
    }

    public boolean isAllowedOrigin(String origin) {
        return origin != null && allowedOrigin.matcher(origin).matches();
    }

    /**
     * The URL to send the browser to. {@code return_to} points back at the
     * SPA's origin ({@code <origin>/api/auth/steam/callback} — nginx/vite proxy
     * /api to this backend) and carries the origin along as {@code o}, so the
     * callback knows where to bounce the browser afterwards.
     */
    public String buildLoginUrl(String origin) {
        String returnTo = origin + "/api/auth/steam/callback?o=" + urlEncode(origin);
        return STEAM_OPENID_ENDPOINT
                + "?openid.ns=" + urlEncode("http://specs.openid.net/auth/2.0")
                + "&openid.mode=checkid_setup"
                + "&openid.claimed_id=" + urlEncode("http://specs.openid.net/auth/2.0/identifier_select")
                + "&openid.identity=" + urlEncode("http://specs.openid.net/auth/2.0/identifier_select")
                + "&openid.return_to=" + urlEncode(returnTo)
                + "&openid.realm=" + urlEncode(origin);
    }

    /**
     * Verify the assertion Steam redirected back with, by replaying every
     * {@code openid.*} parameter to Steam with {@code mode=check_authentication}
     * — Steam answers {@code is_valid:true} only for an assertion IT just
     * signed. Returns the SteamID64, or null for anything invalid.
     */
    public String verifyAssertion(Map<String, String[]> params) {
        String claimedId = first(params, "openid.claimed_id");
        Matcher m = CLAIMED_ID.matcher(claimedId == null ? "" : claimedId);
        if (!m.matches()) return null;
        String steamId = m.group(1);

        StringBuilder body = new StringBuilder();
        for (Map.Entry<String, String[]> e : params.entrySet()) {
            if (!e.getKey().startsWith("openid.")) continue;
            String value = e.getValue() != null && e.getValue().length > 0 ? e.getValue()[0] : "";
            if (e.getKey().equals("openid.mode")) value = "check_authentication";
            if (body.length() > 0) body.append('&');
            body.append(urlEncode(e.getKey())).append('=').append(urlEncode(value));
        }
        if (first(params, "openid.mode") == null) return null;

        try {
            HttpRequest request = HttpRequest.newBuilder(URI.create(STEAM_OPENID_ENDPOINT))
                    .timeout(Duration.ofSeconds(10))
                    .header("Content-Type", "application/x-www-form-urlencoded")
                    .POST(HttpRequest.BodyPublishers.ofString(body.toString()))
                    .build();
            HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() != 200 || !response.body().contains("is_valid:true")) {
                log.warn("steam check_authentication refused (status {}, steamId {})",
                        response.statusCode(), steamId);
                return null;
            }
            return steamId;
        } catch (Exception ex) {
            log.warn("steam check_authentication failed: {}", ex.getMessage());
            return null;
        }
    }

    /**
     * Current persona name from the public profile XML (keyless, works for
     * private profiles too — the persona itself is always public). Null on any
     * failure; callers treat the name as decoration, never as identity.
     */
    public String fetchPersonaName(String steamId) {
        try {
            HttpRequest request = HttpRequest
                    .newBuilder(URI.create("https://steamcommunity.com/profiles/" + steamId + "?xml=1"))
                    .timeout(Duration.ofSeconds(6))
                    .GET()
                    .build();
            HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() != 200) return null;
            Matcher m = PERSONA_XML.matcher(response.body());
            return m.find() ? m.group(1).trim() : null;
        } catch (Exception ex) {
            log.info("persona fetch failed for {}: {}", steamId, ex.getMessage());
            return null;
        }
    }

    private static String first(Map<String, String[]> params, String key) {
        String[] v = params.get(key);
        return v != null && v.length > 0 ? v[0] : null;
    }

    private static String urlEncode(String s) {
        return URLEncoder.encode(s, StandardCharsets.UTF_8);
    }
}
