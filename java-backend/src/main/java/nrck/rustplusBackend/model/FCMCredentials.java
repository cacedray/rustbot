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

    /**
     * Does this blob carry the two fields a listener actually needs?
     *
     * <p>The constructor above walks four dereferences deep. Called on a
     * credentials document that is missing any of them it throws NPE — which is
     * a 500 at the settings toggle, an exception out of every listener-restore
     * pass for that user, and (before the caller was fixed) a 500 that arrived
     * only AFTER the user's working credentials had already been deleted.
     * Anything that builds one of these from stored or uploaded JSON asks this
     * first.
     */
    public static boolean isUsable(RustPlusCredentials credentials) {
        if (credentials == null || credentials.getFcm_credentials() == null) return false;
        RustPlusCredentials.FcmCredentials.Gcm gcm = credentials.getFcm_credentials().getGcm();
        return gcm != null
                && gcm.getAndroidId() != null && !gcm.getAndroidId().isBlank()
                && gcm.getSecurityToken() != null && !gcm.getSecurityToken().isBlank();
    }
}
