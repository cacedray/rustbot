import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "../context/AuthContext";
import { linkRustPlus } from "../services/botservices";

// The "Link with Rust+" flow, shared by User Settings, the dashboard's setup
// checklist and the per-server "link expired" banner. Lifted out of
// UserSettings.tsx unchanged in behaviour: a Steam login popup on Facepunch's
// own site, the browser extension hands the captured auth token back over
// postMessage, the backend registers it.

export type LinkState = "idle" | "waiting" | "registering" | "success" | "error";

// "unknown" = we have no way to look right now (no extension id configured, and no
// login handshake has run this session). It is NOT a synonym for "installed".
export type ExtPresence = "unknown" | "present" | "absent";

export const RUSTPLUS_LOGIN_ORIGIN = "https://companion-rust.facepunch.com";

// The published listing (browser-extension/README.md). The Chrome Web Store is ALWAYS
// the preferred install path — one click, no developer mode, auto-updates, and Google
// has reviewed it — so it is the primary call to action and the zip is only a fallback.
// Baked in as defaults so any deployment gets it without .env plumbing; VITE_* still
// overrides for forks. Note the listing's ?authuser/&hl/&pli query params are dropped:
// hl=de would pin every visitor to German.
export const EXT_ID =
  (import.meta.env.VITE_EXT_ID as string | undefined) || "ppnbebgdgijhlkjmlpoamafgbiklmhhk";
export const EXT_STORE_URL =
  (import.meta.env.VITE_EXT_STORE_URL as string | undefined) ||
  `https://chromewebstore.google.com/detail/rust+-link-rustplus-mono/${EXT_ID}`;

// Shown once a link attempt stalls or ends with no token. Another bot's extension
// on the same Facepunch login page competes for the same callback: shim.js stands
// aside if window.ReactNativeWebView is already set, so the other one takes the
// token, shows its own page in our popup, and the dashboard never hears a thing
// (no POST /user/linkRustPlus at all). Nothing server-side can see that happen.
// User-visible copy never names the other bot.
export const LINK_OTHER_EXTENSION_HINT =
  "Not linking? Turn off any other Rust+ extensions in your browser and keep Rust+ Link (rustplus-mono) on, then try again.";

// Several surfaces can each start a link, and they all open the SAME named
// popup ("rustplus-login"), so a second click reuses the first window. Only the
// attempt that opened it most recently may consume the token, or one sign-in
// would register twice.
let activeAttempt: symbol | null = null;

export const useRustPlusLink = (onLinked?: () => void | Promise<void>) => {
  const { token } = useAuth();
  const [linkState, setLinkState] = useState<LinkState>("idle");
  const [linkError, setLinkError] = useState<string | null>(null);
  const [extPresence, setExtPresence] = useState<ExtPresence>("unknown");
  // An attempt went quiet or ended with no token. Deliberately survives the popup
  // closing and the next click: that retry is when the hint is being followed.
  // Only a token arriving clears it, because that proves the handoff works.
  const [linkStuck, setLinkStuck] = useState(false);
  const loginPopup = useRef<Window | null>(null);
  const attempt = useRef<symbol | null>(null);
  // Held in a ref so a caller passing an inline callback does not re-arm the
  // handshake effect on every render.
  const onLinkedRef = useRef(onLinked);
  useEffect(() => {
    onLinkedRef.current = onLinked;
  }, [onLinked]);

  // Live presence probe. The content script only runs on companion-rust.facepunch.com, so
  // this page can never see the extension directly — but any page may fetch a file the
  // extension declares in web_accessible_resources, and that fetch succeeds ONLY if it is
  // really installed.
  //
  // A probe can only ever prove PRESENCE — a failure is not proof of absence:
  //   * the browser isn't Chromium (Firefox serves extensions from
  //     moz-extension://<random-uuid>, so a chrome-extension:// fetch always fails);
  //   * the installed copy is OLDER than 1.3.0 and simply has no present.json to serve
  //     (exactly the state of the 1.2.0 build that is on the Web Store today).
  // Calling either of those "Not installed" would be a confident lie about something we
  // did not actually check. So a failed probe means "unknown", and only a silent login
  // handshake proves absence.
  const probeExtension = useCallback(async () => {
    if (!EXT_ID || !("chrome" in window)) {
      setExtPresence("unknown");
      return;
    }
    try {
      const res = await fetch(`chrome-extension://${EXT_ID}/present.json`, { cache: "no-store" });
      setExtPresence(res.ok ? "present" : "unknown");
    } catch {
      setExtPresence("unknown");
    }
  }, []);

  // Sends the captured Steam auth token to the backend, which runs the whole
  // fcm-register (FCM device + Expo token + Rust Companion API) via the bot,
  // stores the credentials and (re)starts the listener.
  const completeLink = useCallback(
    async (authToken: string) => {
      setLinkState("registering");
      setLinkError(null);
      setLinkStuck(false);
      const result = await linkRustPlus(authToken, token);
      if (result.ok) {
        setLinkState("success");
        // Again here: closing the popup above can race the closed-poll below.
        setLinkStuck(false);
        await onLinkedRef.current?.();
      } else {
        setLinkState("error");
        setLinkError(
          result.message ?? "Registration failed, try again (a token is only valid for a short while).",
        );
      }
    },
    [token],
  );

  // While a login popup is open, wait for the browser extension to hand the
  // auth token back via postMessage (see browser-extension/shim.js). A repeated
  // "hello" handshake tells the shim which origin to deliver the token to; its
  // "ready" reply doubles as presence detection for the extension.
  useEffect(() => {
    if (linkState !== "waiting") return;
    // Per-attempt, so a silent handshake is read as evidence of ABSENCE — the old
    // code could only ever learn "present", which is half a detector.
    let answered = false;
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== RUSTPLUS_LOGIN_ORIGIN) return;
      const data = e.data as { source?: string; token?: string; ready?: boolean };
      if (data?.source !== "rustplus-mono-link") return;
      if (data.ready) {
        answered = true;
        setExtPresence("present");
        return;
      }
      if (typeof data.token !== "string") return;
      // Another surface opened the popup after this one: the token is theirs.
      if (activeAttempt !== attempt.current) return;
      activeAttempt = null;
      loginPopup.current?.close();
      completeLink(data.token);
    };
    window.addEventListener("message", onMessage);
    const helloTimer = window.setInterval(() => {
      loginPopup.current?.postMessage({ source: "rustplus-mono-link-hello" }, "*");
    }, 700);
    // Several seconds of hellos with no "ready" back: the extension isn't there.
    // Recording that (rather than only ever recording "seen") is what lets the panel
    // correct itself the moment someone uninstalls.
    const hintTimer = window.setTimeout(() => {
      if (!answered) {
        setExtPresence("absent");
        setLinkStuck(true);
      }
    }, 6000);
    // popup closed without a token -> back to idle. Our extension may well have said
    // "ready" here: which of two extensions ends up holding the callback depends on
    // the order they were injected in, so this is the other half of the clash.
    const closedPoll = window.setInterval(() => {
      if (loginPopup.current?.closed) {
        setLinkState("idle");
        setLinkStuck(true);
      }
    }, 1000);
    return () => {
      window.removeEventListener("message", onMessage);
      window.clearInterval(helloTimer);
      window.clearTimeout(hintTimer);
      window.clearInterval(closedPoll);
    };
  }, [linkState, completeLink]);

  const startLink = useCallback(() => {
    const popup = window.open(`${RUSTPLUS_LOGIN_ORIGIN}/login`, "rustplus-login", "width=800,height=760");
    if (!popup) {
      setLinkState("error");
      setLinkError("Popup blocked, allow popups for this site and try again.");
      return;
    }
    loginPopup.current = popup;
    const mine = Symbol("rustplus-link");
    attempt.current = mine;
    activeAttempt = mine;
    setLinkError(null);
    setLinkState("waiting");
  }, []);

  return {
    linkState,
    linkError,
    extPresence,
    linkStuck,
    probeExtension,
    startLink,
    busy: linkState === "waiting" || linkState === "registering",
  };
};
