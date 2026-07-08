package nrck.rustplusBackend.model;

import lombok.AllArgsConstructor;
import lombok.Data;
import lombok.NoArgsConstructor;

@Data
@AllArgsConstructor
@NoArgsConstructor
public class FCMCredentials {

    String androidId;
    String securityToken;
    String userId;
    // "on"/"off" makes the node-bot's /user/fcmListen idempotent instead of a
    // toggle — required now that the persisted listener state is re-pushed on
    // every reconnect. null = legacy toggle.
    String desired;

    //TODO: COULD SAVE (?HISTORY) OF PERSISTENDIDs, to prevent multiple calls on same notif on application restart

    public FCMCredentials(RustPlusCredentials rustPlusCredentials, String userId, String desired) {
        this.androidId = rustPlusCredentials.getFcm_credentials().getGcm().getAndroidId();
        this.securityToken = rustPlusCredentials.getFcm_credentials().getGcm().getSecurityToken();
        this.userId = userId;
        this.desired = desired;
    }
}
