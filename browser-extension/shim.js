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

    // Handshake: the dashboard that opened this popup announces itself with a
    // "hello" message. The browser stamps the true origin on that event, so the
    // token can later be delivered to exactly that origin instead of "*".
    // The "ready" reply doubles as presence detection for the dashboard UI.
    let dashboardOrigin = null;
    window.addEventListener("message", (e) => {
        if (!window.opener || e.source !== window.opener) return;
        if (!e.data || e.data.source !== "rustplus-mono-link-hello") return;
        dashboardOrigin = e.origin;
        window.opener.postMessage({ source: "rustplus-mono-link", ready: true }, dashboardOrigin);
    });

    const showResult = (auth) => {
        const box = document.createElement("div");
        box.style.cssText =
            "position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;" +
            "background:#1a1a1a;color:#eee;font-family:system-ui,sans-serif;text-align:center;padding:24px;";

        const inner = document.createElement("div");
        inner.style.cssText = "max-width:560px;";

        const title = document.createElement("h2");
        title.textContent = "Steam account linked ✔";
        inner.appendChild(title);

        const note = document.createElement("p");
        note.textContent = window.opener
            ? dashboardOrigin
                ? `The token was handed to ${dashboardOrigin} — if that is your dashboard, this window can be closed.`
                : "The token was handed to the window that opened this popup — this window can be closed."
            : "This window wasn't opened by the dashboard, so the token could not be delivered automatically. Copy it below and paste it into User Settings → “paste token”.";
        inner.appendChild(note);

        const copyBtn = document.createElement("button");
        copyBtn.textContent = "Copy token";
        copyBtn.style.cssText =
            "padding:8px 16px;border:0;border-radius:6px;background:#cd412b;color:#fff;cursor:pointer;font-size:14px;";
        copyBtn.addEventListener("click", () => {
            navigator.clipboard?.writeText(auth.Token).then(() => {
                copyBtn.textContent = "Copied!";
            });
        });
        inner.appendChild(copyBtn);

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

            if (window.opener) {
                // Deliver to the handshaken dashboard origin when known; "*" only
                // as a fallback for dashboards that predate the handshake.
                window.opener.postMessage(
                    { source: "rustplus-mono-link", token: auth.Token, steamId: auth.SteamId },
                    dashboardOrigin || "*"
                );
            }
            showResult(auth);
        },
    };
})();
