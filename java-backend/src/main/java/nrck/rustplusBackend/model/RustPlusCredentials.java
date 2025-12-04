package nrck.rustplusBackend.model;

import com.fasterxml.jackson.annotation.JsonIgnore;
import lombok.Data;
import org.springframework.data.annotation.Id;
import org.springframework.data.mongodb.core.mapping.Document;

@Data
@Document(collection = "rustplus_credentials")
public class RustPlusCredentials {

    @Id
    @JsonIgnore
    public String id;
    public FcmCredentials fcm_credentials;
    public String expo_push_token;
    public String rustplus_auth_token;

    @Data
    public static class FcmCredentials {
        public Gcm gcm;
        public Fcm fcm;

        @Data
        public static class Gcm {
            public String androidId;
            public String securityToken;
        }

        @Data
        public static class Fcm {
            public String token;
        }
    }
}
