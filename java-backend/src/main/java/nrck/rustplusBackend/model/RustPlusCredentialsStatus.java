package nrck.rustplusBackend.model;

/**
 * What {@code GET /user/getCred} answers: enough to render "linked / not
 * linked" and which device, and nothing an attacker can use.
 *
 * <p>That endpoint used to return the whole {@code RustPlusCredentials}
 * document to the browser — the Rust+ auth token, the Expo push token and the
 * FCM/GCM secrets. It made a stolen JWT worth a stolen Rust+ session: the token
 * is good for roughly two weeks and speaks for the user's Steam account.
 *
 * <p>The SPA never needed any of it. It read exactly one thing: the last four
 * characters of {@code androidId}, to show which device is linked.
 */
public record RustPlusCredentialsStatus(boolean linked, String deviceTail) {

    public static RustPlusCredentialsStatus of(RustPlusCredentials credentials) {
        String androidId = null;
        if (credentials != null
                && credentials.getFcm_credentials() != null
                && credentials.getFcm_credentials().getGcm() != null) {
            androidId = credentials.getFcm_credentials().getGcm().getAndroidId();
        }
        String tail = androidId != null && androidId.length() >= 4
                ? androidId.substring(androidId.length() - 4)
                : null;
        return new RustPlusCredentialsStatus(credentials != null, tail);
    }
}
