package nrck.rustplusBackend.model;

import lombok.AllArgsConstructor;
import lombok.Getter;
import lombok.NoArgsConstructor;
import lombok.Setter;
import org.springframework.data.annotation.Id;
import org.springframework.data.mongodb.core.index.Indexed;
import org.springframework.data.mongodb.core.mapping.Document;

import java.util.Date;

@Setter @Getter
@AllArgsConstructor
@NoArgsConstructor
@Document(collection = "register_tokens")
public class RegisterToken {

    @Id
    String id;

    // existsByToken runs on every registration attempt and every /user/testToken
    // — unindexed it was a collection scan of the spent-code ledger.
    @Indexed
    String token;

    @Indexed(expireAfter = "0")
    private Date expiresAt;

}
