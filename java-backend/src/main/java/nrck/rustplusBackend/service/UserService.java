package nrck.rustplusBackend.service;

import nrck.rustplusBackend.AuthUtils;
import nrck.rustplusBackend.model.User;
import nrck.rustplusBackend.repo.UserRepository;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.userdetails.UserDetails;
import org.springframework.stereotype.Service;

import java.util.Optional;

@Service
public class UserService {

    private final RegisterTokenService registerTokenService;
    private final UserRepository userRepository;

    public UserService(RegisterTokenService registerTokenService, UserRepository userRepository) {
        this.registerTokenService = registerTokenService;
        this.userRepository = userRepository;
    }

    public String generateRegistrationToken(Authentication authentication) {
        if (AuthUtils.hasAuth(authentication, "generateRegistrationToken")) {
            try {
                return registerTokenService.generateToken();
            } catch (Exception e) {
                throw new RuntimeException(e);
            }
        }
        return "Forbidden";
    }

    public String addAuthorities(Authentication authentication, String authority) {
        if (AuthUtils.hasAuth(authentication, "addAuthorities")) {
            UserDetails userDetails = (UserDetails) authentication.getPrincipal();
            Optional<User> userOpt = userRepository.findByUsername(userDetails.getUsername());
            if (userOpt.isPresent()) {
                User user = userOpt.get();
                user.addAuthority(authority);
                userRepository.save(user);
                return "Authority added";
            }
            return "Failed to find User";
        }
        return "Forbidden";
    }

    public String testToken(String token) {
        try {
            return registerTokenService.validateToken(token) + "";
        } catch (Exception e)  {
            throw new RuntimeException(e);
        }
    }
}
