package nrck.rustplusBackend;

import io.jsonwebtoken.JwtException;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.core.userdetails.UsernameNotFoundException;
import org.springframework.security.web.authentication.WebAuthenticationDetailsSource;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;

@Component
public class JwtAuthFilter extends OncePerRequestFilter {

    @Autowired
    private JwtService jwtService;

    @Autowired
    private UserDetailsService userDetailsService;

    /**
     * Login and the Steam flow only. A browser still holding an expired token has
     * to be able to log in again — judging those on a stale Authorization header
     * would 401 the very request that fixes it.
     *
     * <p>Deliberately NOT all of {@code /auth/**}: {@code /auth/logout} needs the
     * filter to run so it knows whose sessions to revoke, and so do
     * {@code /auth/me}, {@code /auth/refresh} and {@code /auth/permissions}.
     */
    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        String path = request.getServletPath();
        // /auth/steam/** is the login flow itself (redirects + ticket POSTs) —
        // a stale Authorization header the SPA still carries must not 401 the
        // very requests that establish the new session. /auth/me is NOT here:
        // it exists to turn a bearer token into a session, so it needs the filter.
        return path.startsWith("/auth/login")
                || path.startsWith("/auth/steam");
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request,
                                    HttpServletResponse response,
                                    FilterChain filterChain)
            throws ServletException, IOException {

        final String authHeader = request.getHeader("Authorization");

        if (authHeader == null || !authHeader.startsWith("Bearer ")) {
            filterChain.doFilter(request, response);
            return;
        }

        final String jwt = authHeader.substring(7);

        // Everything that touches the token is inside the try. It used to sit
        // OUTSIDE: extractUsername throws ExpiredJwtException on an expired token,
        // so every user's session ending produced a 500 rather than a 401 — an
        // event that happens to everyone, on a clock, once a day.
        try {
            String username = jwtService.extractUsername(jwt);

            if (username != null && SecurityContextHolder.getContext().getAuthentication() == null) {
                UsrDetails userDetails = (UsrDetails) userDetailsService.loadUserByUsername(username);

                if (jwtService.isTokenValid(jwt, userDetails)) {
                    UsernamePasswordAuthenticationToken authToken =
                            new UsernamePasswordAuthenticationToken(
                                    userDetails,
                                    null,
                                    userDetails.getAuthorities()
                            );
                    authToken.setDetails(new WebAuthenticationDetailsSource().buildDetails(request));

                    SecurityContextHolder.getContext().setAuthentication(authToken);
                } else {
                    // Expired, revoked (token version bumped) or belonging to a
                    // disabled account. Answer 401 rather than falling through to
                    // Spring Security's 403: the SPA needs to tell "your session
                    // ended, log in again" from "you may not do that".
                    unauthorized(response, "session expired");
                    return;
                }
            }
        } catch (JwtException | IllegalArgumentException | UsernameNotFoundException ex) {
            unauthorized(response, "invalid token");
            return;
        }

        filterChain.doFilter(request, response);
    }

    private void unauthorized(HttpServletResponse response, String reason) throws IOException {
        SecurityContextHolder.clearContext();
        response.setStatus(HttpServletResponse.SC_UNAUTHORIZED);
        response.setContentType("application/json");
        response.getWriter().write("{\"error\":\"" + reason + "\"}");
    }

}
