package nrck.rustplusBackend.model;

import lombok.AllArgsConstructor;
import lombok.Getter;
import lombok.Setter;
import org.springframework.data.annotation.Id;
import org.springframework.data.mongodb.core.mapping.Document;

import java.util.List;

@Getter @Setter
@AllArgsConstructor
@Document(collection = "rustplusbots")
public class RustPlusBot {
    @Id
    String id;

    String name;
    String ip;
    String port;
    String steam;
    String token;

    List<String> allowedUsers;
    String ownerId;

    public void addAllowedUser(String allowedUser) {
        this.allowedUsers.add(allowedUser);
    }

    public void removeAllowedUser(String allowedUser) {
        this.allowedUsers.remove(allowedUser);
    }
}
