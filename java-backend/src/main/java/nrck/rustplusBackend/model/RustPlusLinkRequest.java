package nrck.rustplusBackend.model;

import lombok.AllArgsConstructor;
import lombok.Data;
import lombok.NoArgsConstructor;

/**
 * Body of POST /user/linkRustPlus (from the dashboard) and of the forwarded
 * POST /user/fcmRegister call to the node-bot: the Rust+ auth token captured
 * by the browser-extension Steam login flow.
 */
@Data
@AllArgsConstructor
@NoArgsConstructor
public class RustPlusLinkRequest {

    String authToken;
}
