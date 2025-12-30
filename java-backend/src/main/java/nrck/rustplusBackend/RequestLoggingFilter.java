package nrck.rustplusBackend;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;

import java.io.IOException;

@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
public class RequestLoggingFilter implements jakarta.servlet.Filter {

    @Override
    public void doFilter(
            jakarta.servlet.ServletRequest request,
            jakarta.servlet.ServletResponse response,
            FilterChain chain) throws IOException, ServletException {

        HttpServletRequest httpRequest = (HttpServletRequest) request;

        /*System.out.println("Incoming request: " + httpRequest.getMethod() + " " + httpRequest.getRequestURI());
        httpRequest.getHeaderNames().asIterator()
                .forEachRemaining(header -> System.out.println(header + ": " + httpRequest.getHeader(header)));*/

        chain.doFilter(request, response);
    }
}