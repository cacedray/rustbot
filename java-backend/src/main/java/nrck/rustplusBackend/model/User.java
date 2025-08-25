package nrck.rustplusBackend.model;

import lombok.Getter;
import lombok.Setter;
import org.springframework.data.annotation.Id;
import org.springframework.data.mongodb.core.mapping.Document;

import java.util.ArrayList;
import java.util.List;

@Document(collection = "users")
@Getter @Setter
public class User {
    @Id
    public String id;

    public String username;
    public String password;
    public String steamId;

    public List<String> sharedBots;

    public void addSharedBot(String userId) {
        if (sharedBots == null) sharedBots = new ArrayList<>();
        sharedBots.add(userId);
    }

    public void removeSharedBot(String userId) {
        if (sharedBots == null) sharedBots = new ArrayList<>();
        sharedBots.remove(userId);
    }
}
