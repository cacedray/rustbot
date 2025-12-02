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

    //TODO: COULD SAVE (?HISTORY) OF PERSISTENDIDs, to prevent multiple calls on same notif on application restart

    public FCMCredentials(RustPlusCredentials rustPlusCredentials, String userId) {
        this.androidId = rustPlusCredentials.getFcm_credentials().getGcm().getAndroidId();
        this.securityToken = rustPlusCredentials.getFcm_credentials().getGcm().getSecurityToken();
        this.userId = userId;
    }
}
