# Rust+ Link browser extension

Tiny companion extension for the dashboard's **User Settings → Link with Rust+**
flow. It replaces the manual `npx @liamcottle/rustplus.js fcm-register` +
config.json upload.

## Why an extension is needed

Facepunch's Steam login page (`companion-rust.facepunch.com/login`) is built for
the Rust+ mobile app's WebView: after login it hands the auth token to
`window.ReactNativeWebView.postMessage(...)` — the token never appears in any URL,
so a normal web page cannot capture it (cross-origin windows are sealed).
liamcottle's CLI works around this by launching Chrome with
`--disable-web-security`; an extension content script is the clean, sanctioned way
to do the same thing. The script ([shim.js](shim.js)) runs only on
`companion-rust.facepunch.com`, provides the missing `ReactNativeWebView` callback,
and forwards the captured token to the dashboard tab that opened the login popup.
The dashboard then completes the whole registration (FCM device, Expo push token,
Rust Companion API) server-side.

## Install (local / unpacked)

Chrome / Edge / Brave:

1. Get the files: **User Settings → Rust+ Credentials → Manual install →
   Download the extension** (serves `web/public/rustplus-link-extension.zip` —
   rebuild that zip whenever this folder changes: `Compress-Archive -Path
   browser-extension\* -DestinationPath web\public\rustplus-link-extension.zip
   -Force`), or use this folder from a repo checkout directly.
2. Open `chrome://extensions` (Edge: `edge://extensions`).
3. Enable **Developer mode** (toggle, top right).
4. Click **Load unpacked** and select the (unzipped) folder. After updating the
   files, hit the reload icon on the extension card.

Firefox 128+: `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on**
→ pick `manifest.json` (temporary add-ons are removed when Firefox closes).

No background worker, no permissions beyond running its content script on
`companion-rust.facepunch.com`. Icons live in `icons/` (regenerate with the
jimp script if the brand color changes).

## Publish to the Chrome Web Store (own listing)

One-time setup, then the dashboard's "Add to Chrome" button lights up:

1. Register as a Chrome Web Store developer (one-time **$5**):
   https://chrome.google.com/webstore/devconsole
2. **New item** → upload `web/public/rustplus-link-extension.zip` (the same zip
   the dashboard serves — it already contains manifest 1.2.x + icons).
3. Listing: name "Rust+ Link", the description from the manifest, the 128px icon
   is bundled; add one screenshot (the User Settings card works).
4. Privacy tab: single purpose = "hand the Rust+ companion auth token from the
   Facepunch login page to the user's own dashboard"; host permission
   justification = the content script must run on companion-rust.facepunch.com
   to receive the token callback; data use = no collection, token goes only to
   the user's own dashboard window. No remote code.
5. Submit for review (typically 1–3 days for a scope this small).
6. After approval, point the dashboard at the listing: set `VITE_EXT_STORE_URL`
   when building the web app, or hardcode `EXT_STORE_URL` in
   `web/src/components/UserSettings.tsx`.

## Use

1. Dashboard → ⚙ User Settings → **Link with Rust+**.
2. Log in with Steam in the popup.
3. The popup confirms, the dashboard registers and stores your credentials, and
   the notification listener starts. Pair servers from the in-game menu as usual.

The whole flow is background-only: no token copying, no config uploads. If the
login page is opened directly (not via the dashboard button), the popup just
says nothing was linked and points back to the dashboard.

## Security notes

- The content script only runs on `companion-rust.facepunch.com` and only reacts
  to the login page's own token callback.
- Since 1.1.0 the dashboard performs a handshake ("hello" → "ready"): the token is
  delivered only to the browser-verified origin that initiated the handshake, and
  the confirmation page names that origin. `"*"` delivery remains only as a
  fallback for pre-handshake dashboards.
- Residual risk: any page you visit could open the login popup and handshake as
  itself. It gets a token only if you then complete a full Steam login inside that
  popup — so treat unexpected Rust+ login popups as phishing and close them. The
  confirmation page always shows who received the token.
- The token is a Rust+ companion auth token (valid ~2 weeks). It is not your Steam
  password; the Steam login itself happens on steamcommunity.com as usual.
