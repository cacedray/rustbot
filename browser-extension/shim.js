/**
 * Rust+ Link — content script for companion-rust.facepunch.com
 *
 * Facepunch's login page is built for the Rust+ mobile app's WebView: after the
 * Steam login completes it delivers the auth token by calling
 * `window.ReactNativeWebView.postMessage(json)` — the token never appears in a URL.
 *
 * This script runs in the page's MAIN world at document_start (before any page
 * script) and provides that callback in a normal browser. When the token arrives
 * it is forwarded to the window that opened this popup (the rustplus-mono
 * dashboard), which finishes the FCM/Expo/Rust+ registration server-side.
 *
 * liamcottle/rustplus.js achieves the same by launching Chrome with
 * --disable-web-security and poking the popup's window from outside; an
 * extension content script is the sanctioned way to do the same injection.
 */
(() => {
    // The real mobile app provides this object natively — never overwrite it,
    // and don't double-install if the script somehow runs twice.
    if (window.ReactNativeWebView) return;

    // Origins allowed to receive a Rust+ token.
    //
    // This list is the whole security of the handoff. Before it, dashboardOrigin
    // was whatever origin sent the hello — checked against nothing — and delivery
    // fell back to "*" when no handshake had happened at all. So ANY website could
    // open this popup and, if the visitor completed the Steam login, walk away
    // with their ~2-week Rust+ token. That is worse than a normal phish: the
    // login page is genuinely Facepunch's, and every user of the dashboard is
    // asked to install this extension.
    //
    // Ports are optional because the dashboard is served on :5173 in some setups
    // and behind the tunnel on :443 in others. Private LAN ranges are here for a
    // dashboard browsed by IP on the home network; no public site can be served
    // from one.
    const ALLOWED_ORIGINS = [
        /^https:\/\/rustbot\.ccdray\.com$/,
        /^http:\/\/home\.example\.net(:\d+)?$/,
        /^https?:\/\/localhost(:\d+)?$/,
        /^https?:\/\/127\.0\.0\.1(:\d+)?$/,
        /^http:\/\/10\.\d{1,3}\.\d{1,3}\.\d{1,3}(:\d+)?$/,
        /^http:\/\/192\.168\.\d{1,3}\.\d{1,3}(:\d+)?$/,
        /^http:\/\/172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}(:\d+)?$/,
    ];

    const isAllowedOrigin = (origin) =>
        typeof origin === "string" && ALLOWED_ORIGINS.some((pattern) => pattern.test(origin));

    // Handshake: the dashboard that opened this popup announces itself with a
    // "hello" message. The browser stamps the true origin on that event — the page
    // cannot forge it — so an allowlist check here is meaningful.
    // The "ready" reply doubles as presence detection for the dashboard UI.
    let dashboardOrigin = null;
    window.addEventListener("message", (e) => {
        if (!window.opener || e.source !== window.opener) return;
        if (!e.data || e.data.source !== "rustplus-mono-link-hello") return;
        if (!isAllowedOrigin(e.origin)) return;
        dashboardOrigin = e.origin;
        window.opener.postMessage({ source: "rustplus-mono-link", ready: true }, dashboardOrigin);
    });

    const showResult = () => {
        const box = document.createElement("div");
        box.style.cssText =
            "position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;" +
            "background:#1a1a1a;color:#eee;font-family:system-ui,sans-serif;text-align:center;padding:24px;";

        const inner = document.createElement("div");
        inner.style.cssText = "max-width:560px;";

        const delivered = !!(window.opener && dashboardOrigin);

        const title = document.createElement("h2");
        title.textContent = delivered ? "Steam account linked ✔" : "Nothing was linked";
        inner.appendChild(title);

        const note = document.createElement("p");
        note.textContent = delivered
            ? `The token was handed to ${dashboardOrigin} — if that is your dashboard, this window can be closed.`
            : "This window wasn't opened by a recognised Rustbot dashboard, so your token was NOT handed over. " +
              "Close it and use the “Link with Rust+” button in your dashboard's user settings instead.";
        inner.appendChild(note);

        box.appendChild(inner);
        document.body.replaceChildren(box);
    };

    window.ReactNativeWebView = {
        postMessage(message) {
            let auth;
            try {
                auth = JSON.parse(message);
            } catch {
                return;
            }
            if (!auth || typeof auth.Token !== "string" || auth.Token.length === 0) return;

            // Deliver ONLY to an origin that completed the handshake and passed the
            // allowlist. There is deliberately no fallback: without a known-good
            // target the safe thing is to hand the token to nobody and say so.
            if (window.opener && dashboardOrigin) {
                window.opener.postMessage(
                    { source: "rustplus-mono-link", token: auth.Token, steamId: auth.SteamId },
                    dashboardOrigin
                );
            }
            showResult();
        },
    };
})();
