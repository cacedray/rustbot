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
    // The ACCOUNT's Steam companion token: `base64url(json).signature`, claims
    // {steamId, iss, exp, version}, 14-day lifetime (RustPlusAuthToken decodes it).
    // Since the relay it is also what every relay socket authenticates with.
    public String rustplus_auth_token;
    // The push DeviceId this registration was made under (node-bot's FCM_DEVICE_ID
    // at link time). Absent on documents that predate it, which means
    // "rustplus-mono" (prod). The weekly token refresh re-registers with Facepunch,
    // and node-bot refuses (409 device_mismatch) when this is not its own id: dev's
    // Mongo holds copies of prod's credentials, and re-registering a prod expo token
    // under dev's device would double every push for that account.
    public String device_id;
    // Epoch ms of the last successful weekly refresh (RustPlusTokenRefresher).
    // null = never refreshed; the token's own `iss` stands in.
    public Long authTokenRefreshedAt;
    // Epoch ms when Facepunch refused this token: a 403 on the weekly refresh, or
    // a relay 403 node-bot reported (POST /system/authTokenRejected). Set means
    // "link Rust+ again": /bots/start stops sending the token and the refresh
    // stops trying it. A re-link writes a new document without it; a successful
    // refresh clears it.
    public Long authTokenRejectedAt;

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
