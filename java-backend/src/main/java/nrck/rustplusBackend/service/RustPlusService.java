package nrck.rustplusBackend.service;

import nrck.rustplusBackend.model.RustPlusBot;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestTemplate;

@Service
public class RustPlusService {

    private final RestTemplate restTemplate;
    private final String URL = "http://home.example.net:2266/bots";
    private final String NEW = "/new";
    private final String START = "/start";
    private final String STOP = "/stop";
    private final String DELETE = "/delete";

    @Autowired
    public RustPlusService(RestTemplate restTemplate) {
        this.restTemplate = restTemplate;
    }

    public ResponseEntity<?> createNewBot(Authentication auth, RustPlusBot bot) {
        String response = restTemplate.postForObject(URL + NEW, bot, String.class);
        System.out.println(response);

        return ResponseEntity.ok("success");
    }

}
