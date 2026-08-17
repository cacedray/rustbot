package nrck.rustplusBackend.service;

import nrck.rustplusBackend.alert.Alert;
import nrck.rustplusBackend.observability.EventLog;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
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
    private static final Pattern AVATAR_XML =
            Pattern.compile("<avatarMedium><!\\[CDATA\\[(.*?)]]></avatarMedium>", Pattern.DOTALL);

    /**
     * How long an assertion's {@code response_nonce} is honoured. The nonce
     * starts with the OP's ISO-8601 timestamp (OpenID 2.0 §10.1), so this is a
     * bound on the assertion itself and not just on our memory of it: an
     * assertion recovered from a log file (the callback's openid parameters ride
     * the query string, so nginx records them) is worthless once this elapses,
     * even across a restart that empties {@link #seenNonces}.
     */
    static final long NONCE_TTL_MS = 10 * 60 * 1000;
    /** Tolerance for our clock running behind Steam's. */
    static final long NONCE_FUTURE_SKEW_MS = 5 * 60 * 1000;

    /**
     * Which web origins may start/finish the flow. The SPA passes its own
     * {@code window.location.origin} and Steam bounces the browser back to it,
     * so an unvalidated origin would let a crafted link deliver a session
     * token to an attacker's page.
     *
     * <p>The default deliberately does NOT accept an arbitrary IPv4 or an
     * arbitrary single-label hostname, which is what it used to do. "Any IPv4"
     * included every PUBLIC address, so a link that genuinely pointed at our own
     * domain could name an attacker-controlled box as the origin and have the
     * flow return there. Private ranges only, plus loopback, plus single-label
     * LAN names (which cannot exist as public domains), plus the deployed hosts.
     * Anything else needs STEAM_ALLOWED_ORIGIN_REGEX set explicitly.
     */
    private final Pattern allowedOrigin;

    /**
     * Nonces of assertions already spent, mapped to their expiry. An OP nonce is
     * single-use by specification, and Steam's {@code check_authentication} does
     * not reliably enforce that for us — so we do.
     */
    private final ConcurrentHashMap<String, Long> seenNonces = new ConcurrentHashMap<>();

    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .followRedirects(HttpClient.Redirect.NORMAL)
            .build();

    private final EventLog events;

    @Autowired
    public SteamAuthService(
            @Value("${steam.allowed-origin-regex:^https?://(localhost|127\\.0\\.0\\.1|\\[::1]|10\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}|192\\.168\\.\\d{1,3}\\.\\d{1,3}|172\\.(1[6-9]|2\\d|3[01])\\.\\d{1,3}\\.\\d{1,3}|[A-Za-z0-9-]+|rustbot\\.ccdray\\.com|home\\.example\\.net)(:\\d+)?$}")
            String allowedOriginRegex,
            EventLog events) {
        this.allowedOrigin = Pattern.compile(allowedOriginRegex);
        this.events = events;
    }

    /** Convenience for tests that only exercise the origin/assertion logic. */
    public SteamAuthService(String allowedOriginRegex) {
        this(allowedOriginRegex, new EventLog());
    }

    public boolean isAllowedOrigin(String origin) {
        return origin != null && allowedOrigin.matcher(origin).matches();
    }

    /**
     * The {@code return_to} we register with Steam for this origin — and the
     * exact string the assertion coming back must carry. One method so the
     * value cannot drift between the request and the check (a mismatch there
     * would refuse every login; a missing check accepts everyone's).
     */
    public String returnToFor(String origin) {
        return origin + "/api/auth/steam/callback?o=" + urlEncode(origin);
    }

    /**
     * The URL to send the browser to. {@code return_to} points back at the
     * SPA's origin ({@code <origin>/api/auth/steam/callback} — nginx/vite proxy
     * /api to this backend) and carries the origin along as {@code o}, so the
     * callback knows where to bounce the browser afterwards.
     */
    public String buildLoginUrl(String origin) {
        String returnTo = returnToFor(origin);
        return STEAM_OPENID_ENDPOINT
                + "?openid.ns=" + urlEncode("http://specs.openid.net/auth/2.0")
                + "&openid.mode=checkid_setup"
                + "&openid.claimed_id=" + urlEncode("http://specs.openid.net/auth/2.0/identifier_select")
                + "&openid.identity=" + urlEncode("http://specs.openid.net/auth/2.0/identifier_select")
                + "&openid.return_to=" + urlEncode(returnTo)
                + "&openid.realm=" + urlEncode(origin);
    }

    /**
     * Verify the assertion Steam redirected back with. Returns the SteamID64, or
     * null for anything invalid.
     *
     * <p><b>Replaying the parameters to Steam is not sufficient on its own</b>,
     * and treating it as sufficient was a full account-takeover hole (found
     * 2026-07-27, closed here). {@code check_authentication} answers
     * {@code is_valid:true} for any assertion Steam signed — it says nothing
     * about who Steam signed it <em>for</em>. So an attacker running any
     * ordinary "Sign in through Steam" website could take the assertion a
     * visitor produced there and post it at our callback: genuinely signed,
     * never used, therefore accepted, and we would hand back a session for that
     * person's account.
     *
     * <p>Binding the assertion to us is the relying party's job (OpenID 2.0
     * §11.1–11.4) and is what the four checks below do, in cost order:
     *
     * <ol>
     *   <li>{@code return_to} is signed by the OP, so requiring it to equal the
     *       URL we would have registered for this origin is what proves the
     *       assertion was issued to <em>this</em> site;</li>
     *   <li>{@code op_endpoint} must be Steam, so an assertion from some other
     *       OpenID provider cannot be laundered through;</li>
     *   <li>{@code identity} must equal {@code claimed_id}, since we asked for
     *       {@code identifier_select} and the two agree in any honest answer;</li>
     *   <li>{@code response_nonce} must be fresh and unspent — which is what
     *       stops an assertion recovered from a log file being replayed.</li>
     * </ol>
     *
     * @param expectedReturnTo {@link #returnToFor} for the already-validated origin
     */
    public String verifyAssertion(Map<String, String[]> params, String expectedReturnTo) {
        String claimedId = first(params, "openid.claimed_id");
        Matcher m = CLAIMED_ID.matcher(claimedId == null ? "" : claimedId);
        if (!m.matches()) return null;
        String steamId = m.group(1);

        if (first(params, "openid.mode") == null) return null;

        // (1) Issued to US, not to whoever else asked Steam a question today.
        //
        // This refusal is ALERTED, not merely logged, and it is the only place in
        // the codebase where a single occurrence justifies that. Every other
        // security refusal here has a boring explanation available — a stale tab,
        // a double submit, someone's clock. This one does not: a correctly signed
        // assertion naming a different site's return_to did not arrive by
        // accident. Somebody took an assertion from elsewhere and posted it at us,
        // which is precisely the takeover this check exists to stop. The alert key
        // is fixed, so an attacker looping the request produces one alert and not
        // ten thousand.
        String returnTo = first(params, "openid.return_to");
        if (expectedReturnTo == null || !expectedReturnTo.equals(returnTo)) {
            log.warn("steam assertion for {} rejected: return_to {} was issued to someone else (expected {})",
                    steamId, returnTo, expectedReturnTo);
            events.event("steam.assertion.foreign_return_to")
                    .with("steamId", steamId)
                    .with("returnTo", returnTo)
                    .with("expected", expectedReturnTo)
                    .alert("steam.assertion.foreign", Alert.Severity.CRITICAL,
                            "a Steam assertion issued to another website was replayed at our login");
            return null;
        }

        // (2) Signed by Steam's OP, not by some other provider we then ask Steam about.
        String opEndpoint = first(params, "openid.op_endpoint");
        if (!STEAM_OPENID_ENDPOINT.equals(opEndpoint)) {
            log.warn("steam assertion for {} rejected: op_endpoint {}", steamId, opEndpoint);
            events.event("steam.assertion.foreign_op")
                    .with("steamId", steamId)
                    .with("opEndpoint", opEndpoint)
                    .alert("steam.assertion.foreign", Alert.Severity.CRITICAL,
                            "a Steam login was attempted with a non-Steam OpenID provider");
            return null;
        }

        // (3) The identity asserted and the identity claimed are the same person.
        if (!claimedId.equals(first(params, "openid.identity"))) {
            log.warn("steam assertion for {} rejected: identity does not match claimed_id", steamId);
            events.event("steam.assertion.identity_mismatch").with("steamId", steamId).warn();
            return null;
        }

        // (4) Fresh and single-use. Consumed BEFORE the network call so two
        // concurrent replays cannot both pass while the first is in flight;
        // burning a nonce on a failed verification costs nothing, because a
        // browser retrying login produces a new assertion anyway.
        if (!consumeNonce(first(params, "openid.response_nonce"), steamId)) return null;

        StringBuilder body = new StringBuilder();
        for (Map.Entry<String, String[]> e : params.entrySet()) {
            if (!e.getKey().startsWith("openid.")) continue;
            String value = e.getValue() != null && e.getValue().length > 0 ? e.getValue()[0] : "";
            if (e.getKey().equals("openid.mode")) value = "check_authentication";
            if (body.length() > 0) body.append('&');
            body.append(urlEncode(e.getKey())).append('=').append(urlEncode(value));
        }

        if (!checkAuthentication(body.toString())) {
            log.warn("steam check_authentication refused the assertion for steamId {}", steamId);
            return null;
        }
        return steamId;
    }

    /**
     * The signature half: ask Steam whether it signed this. Split out as a seam
     * so the checks above can be tested without a network round trip.
     */
    boolean checkAuthentication(String formBody) {
        try {
            HttpRequest request = HttpRequest.newBuilder(URI.create(STEAM_OPENID_ENDPOINT))
                    .timeout(Duration.ofSeconds(10))
                    .header("Content-Type", "application/x-www-form-urlencoded")
                    .POST(HttpRequest.BodyPublishers.ofString(formBody))
                    .build();
            HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
            return response.statusCode() == 200 && response.body().contains("is_valid:true");
        } catch (Exception ex) {
            log.warn("steam check_authentication failed: {}", ex.getMessage());
            return false;
        }
    }

    /**
     * True when this nonce is well-formed, recent, and has not been seen before
     * — and records it as spent. The nonce begins with the OP's ISO-8601
     * timestamp, which is what lets us refuse a stale one outright instead of
     * relying on a map that a restart empties.
     */
    private boolean consumeNonce(String nonce, String steamId) {
        // The timestamp runs to the first 'Z' and the random tail follows it.
        // Located rather than assumed at a fixed width, so a fractional-second
        // stamp parses too — hard-coding 20 characters would refuse every login
        // the day Steam started emitting milliseconds.
        int endOfStamp = nonce == null ? -1 : nonce.indexOf('Z');
        if (endOfStamp < 0) {
            log.warn("steam assertion for {} rejected: missing or shapeless response_nonce", steamId);
            return false;
        }
        long now = System.currentTimeMillis();
        long issuedAt;
        try {
            issuedAt = Instant.parse(nonce.substring(0, endOfStamp + 1)).toEpochMilli();
        } catch (DateTimeParseException ex) {
            // Spec-mandated format (OpenID 2.0 §10.1). Refusing is the strict
            // reading; the raw value is logged so that if Steam ever changes the
            // shape, the reason every login started failing is one line away.
            log.warn("steam assertion for {} rejected: unparseable response_nonce '{}'", steamId, nonce);
            return false;
        }
        if (now - issuedAt > NONCE_TTL_MS || issuedAt - now > NONCE_FUTURE_SKEW_MS) {
            log.warn("steam assertion for {} rejected: response_nonce is {}ms old", steamId, now - issuedAt);
            return false;
        }

        // Prune before insert: entries are only useful until they age out of the
        // window above, so the map stays proportional to real login traffic.
        seenNonces.values().removeIf(expiry -> expiry <= now);
        if (seenNonces.putIfAbsent(nonce, issuedAt + NONCE_TTL_MS) != null) {
            log.warn("steam assertion for {} rejected: response_nonce already spent (replay)", steamId);
            return false;
        }
        return true;
    }

    /** Persona name + avatar URL out of one profile-XML fetch. Fields null on miss. */
    public record SteamProfile(String persona, String avatar) {
        public static final SteamProfile EMPTY = new SteamProfile(null, null);
    }

    /**
     * Current persona name from the public profile XML (keyless, works for
     * private profiles too — the persona itself is always public). Null on any
     * failure; callers treat the name as decoration, never as identity.
     */
    public String fetchPersonaName(String steamId) {
        return fetchProfile(steamId).persona();
    }

    /**
     * Persona + avatar in ONE fetch (the avatar feeds the friends panel; both
     * ride the same XML document, so a second HTTP request would be waste).
     * Never throws; the empty profile on any failure.
     */
    public SteamProfile fetchProfile(String steamId) {
        try {
            HttpRequest request = HttpRequest
                    .newBuilder(URI.create("https://steamcommunity.com/profiles/" + steamId + "?xml=1"))
                    .timeout(Duration.ofSeconds(6))
                    .GET()
                    .build();
            HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() != 200) return SteamProfile.EMPTY;
            Matcher persona = PERSONA_XML.matcher(response.body());
            Matcher avatar = AVATAR_XML.matcher(response.body());
            return new SteamProfile(
                    persona.find() ? persona.group(1).trim() : null,
                    avatar.find() ? avatar.group(1).trim() : null);
        } catch (Exception ex) {
            log.info("profile fetch failed for {}: {}", steamId, ex.getMessage());
            return SteamProfile.EMPTY;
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
