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
                        .requestMatchers("/auth/**").permitAll()
                        .requestMatchers("/ws**").permitAll()
                        // Liveness only (no details without auth) — for the compose
                        // healthcheck and uptime monitors.
                        .requestMatchers("/actuator/health").permitAll()
                        // /dev/** was permitAll. Those endpoints create privileged
                        // accounts with known passwords and can wipe data; they were
                        // inert only because DEV_ENDPOINTS defaults to false, so one
                        // env flip turned a drive-by GET /dev/setup into an anonymous
                        // database wipe. StartupBootstrap (SERVICE_ACCOUNT_PASSWORD +
                        // ADMIN_USERS) is the supported bootstrap path now, so there
                        // is no reason for these to be reachable without an admin.
                        .requestMatchers("/dev/**").hasAuthority(StartupBootstrap.ADMIN_AUTHORITY)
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
        return new BCryptPasswordEncoder();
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
                if (!origin.isBlank()) patterns.add(origin.trim());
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