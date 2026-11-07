package nrck.rustplusBackend;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.security.config.annotation.web.configurers.AbstractHttpConfigurer;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.authentication.UsernamePasswordAuthenticationFilter;
import org.springframework.web.cors.CorsConfiguration;
import org.springframework.web.cors.CorsConfigurationSource;
import org.springframework.web.cors.UrlBasedCorsConfigurationSource;

import java.util.ArrayList;
import java.util.List;

@Configuration
@EnableWebSecurity
public class SecurityConfig {

    @Autowired
    private JwtAuthFilter jwtAuthFilter;

    // Extra allowed origin patterns (comma-separated) from CORS_ALLOWED_ORIGINS.
    // NOTE: the SPA served by our nginx is SAME-ORIGIN (it calls relative /api,
    // and nginx forwards Host with the port), so it never hits this list —
    // this only matters for genuinely cross-origin callers like a local dev
    // server pointed at a remote backend.
    @Value("${cors.allowed-origins:}")
    private String extraAllowedOrigins;

    @Bean
    public SecurityFilterChain securityFilterChain(HttpSecurity http) throws Exception {
        http
                .csrf(AbstractHttpConfigurer::disable)
                .cors(Customizer.withDefaults())
                .authorizeHttpRequests(auth -> auth
                        // The ERROR dispatch, i.e. Spring Boot rendering a failed
                        // request on /error. Without this, EVERY unhandled exception
                        // and every MVC-level 400/404 reached callers as 403: the
                        // JWT filter does not run on error dispatches and the
                        // stateless context is not carried over, so /error was
                        // judged anonymous and refused. That is how the
                        // relay-only pairing push (2026-11-06: no ip/port, node
                        // answered the start with 400, the exception escaped)
                        // read as "403" in node-bot, which takes 401/403 to mean
                        // its token was rejected and logs in again for nothing.
                        // Permitting the dispatch TYPE (not the /error path)
                        // opens nothing a request can reach directly; the body is
                        // Boot's default {timestamp,status,error,path}, no message
                        // or trace (server.error.include-* default to never).
                        .dispatcherTypeMatchers(jakarta.servlet.DispatcherType.ERROR).permitAll()
                        .requestMatchers("/auth/**").permitAll()
                        .requestMatchers("/ws**").permitAll()
                        // Liveness only (no details without auth) — for the compose
                        // healthcheck and uptime monitors.
                        .requestMatchers("/actuator/health").permitAll()
                        // The visitor beacon. Public BY NECESSITY: the question it
                        // answers is "how many people look at this site and never sign
                        // in", which no authenticated endpoint can see. It is
                        // append-only to a size-capped file, per-IP rate limited, has
                        // no read path, and resolves the IP and username server-side —
                        // so the worst an anonymous caller can do is write lines about
                        // themselves. POST only: there is nothing here to GET.
                        .requestMatchers(org.springframework.http.HttpMethod.POST, "/analytics/collect").permitAll()
                        // Admin panel API — requires the "admin" authority
                        // (granted via ADMIN_USERS / StartupBootstrap).
                        .requestMatchers("/admin/**").hasAuthority(StartupBootstrap.ADMIN_AUTHORITY)
                        // Machine-to-machine: /discord/pair and /discord/getIdByName
                        // take the discordId as a plain parameter, so ANY logged-in
                        // user could consume someone else's pairing token or
                        // enumerate their bots. Only node-bot has business calling
                        // them — it is the thing holding the Discord side. The one
                        // exception is /discord/pairToken, which a user calls for
                        // themselves and which derives identity from their session.
                        .requestMatchers("/discord/pairToken").authenticated()
                        .requestMatchers("/discord/**").hasAuthority(StartupBootstrap.SERVICE_AUTHORITY)
                        // /system/health names internal conditions ("BM egress is
                        // blocked", "no push listeners are running"), which is a
                        // map of where to push on a bad day. /system/status stays
                        // open to any session because the SPA header renders it,
                        // and /actuator/health is still the anonymous probe.
                        .requestMatchers("/system/health").hasAnyAuthority(
                                StartupBootstrap.SERVICE_AUTHORITY, StartupBootstrap.ADMIN_AUTHORITY)
                        // node-bot's relay-gate record (read on boot, written on a
                        // trip). Machine-to-machine only: a trip silences every
                        // relay bot in the system. Admins use /admin/relayGate.
                        .requestMatchers("/system/relayGate", "/system/relayGate/**")
                                .hasAuthority(StartupBootstrap.SERVICE_AUTHORITY)
                        // node-bot's "the relay refused this account token" report:
                        // it marks credentials refused, which stops their bots.
                        .requestMatchers("/system/authTokenRejected")
                                .hasAuthority(StartupBootstrap.SERVICE_AUTHORITY)
                        .requestMatchers("/bots/**").authenticated()
                        .anyRequest().authenticated()
                )
                .sessionManagement(session -> session
                        .sessionCreationPolicy(SessionCreationPolicy.STATELESS)
                )
                .addFilterBefore(jwtAuthFilter, UsernamePasswordAuthenticationFilter.class);

        return http.build();
    }

    @Bean
    public PasswordEncoder passwordEncoder() {
        // Strength 12, up from the library default of 10 (~4x the work per
        // guess). Safe on live data: every bcrypt hash embeds its own cost
        // factor, so existing hashes keep verifying and simply get re-hashed at
        // 12 whenever the password next changes.
        return new BCryptPasswordEncoder(12);
    }

    @Bean
    public CorsConfigurationSource corsConfigurationSource() {
        CorsConfiguration configuration = new CorsConfiguration();
        // Origin patterns so any local dev port (5173, 5190, ...) works, alongside the
        // deployed host. Patterns are required to combine wildcards with allowCredentials.
        List<String> patterns = new ArrayList<>(List.of(
                "http://localhost:*",
                "http://127.0.0.1:*",
                "http://home.example.net",
                "http://home.example.net:*"));
        if (extraAllowedOrigins != null && !extraAllowedOrigins.isBlank()) {
            for (String origin : extraAllowedOrigins.split(",")) {
                String trimmed = origin.trim();
                if (trimmed.isBlank()) continue;
                // allowCredentials is on, so a stray "*" here (or a bare host
                // that isn't an origin at all) would hand every website
                // credentialed access to the API. Entries must look like an
                // http(s) origin and must not be a match-everything wildcard —
                // a config mistake is refused loudly at startup rather than
                // widened silently.
                if (!trimmed.matches("^https?://.+") || trimmed.matches("^https?://\\*(:.*)?$")) {
                    throw new IllegalStateException(
                            "CORS_ALLOWED_ORIGINS entry '" + trimmed + "' is not a valid http(s) origin pattern");
                }
                patterns.add(trimmed);
            }
        }
        configuration.setAllowedOriginPatterns(patterns);
        configuration.setAllowedMethods(List.of("GET", "POST", "PUT", "DELETE", "OPTIONS"));
        configuration.setAllowedHeaders(List.of("*"));
        configuration.setAllowCredentials(true);

        UrlBasedCorsConfigurationSource source = new UrlBasedCorsConfigurationSource();
        source.registerCorsConfiguration("/**", configuration);
        return source;
    }

}