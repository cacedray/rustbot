import { useState, useEffect, useCallback, useRef } from "react";
import { useBots } from "../context/BotsContext";
import { useAuth } from "../context/AuthContext";
import { generateRegistrationToken, generatePairingToken, linkRustPlus, deleteOwnAccount } from "../services/botservices";
import Switch from "./Switch";
import { inviteLink } from "../services/invite";
import { copyText } from "../utils/clipboard";

type SavedConfig = { deviceTail: string | null };
type LinkState = "idle" | "waiting" | "registering" | "success" | "error";

const RUSTPLUS_LOGIN_ORIGIN = "https://companion-rust.facepunch.com";

// Presence is OBSERVED, never remembered.
//
// This used to be a localStorage latch ("rustplusLinkExtensionSeen") set the first
// time the extension ever answered, and never cleared. It gated both the "Add to
// Chrome" link and the manual-install steps, so once you had linked successfully
// even once, uninstalling the extension left the UI insisting it was "Active" —
// and hiding the very install instructions its own error message pointed at
// ("install it (below)", with no below). A stale yes was indistinguishable from a
// real yes, which is the whole bug. So: no cache, and the install path is never
// hidden. See the migration cleanup of this key in the mount effect.
const STALE_EXT_SEEN_KEY = "rustplusLinkExtensionSeen";

// "unknown" = we have no way to look right now (no extension id configured, and no
// login handshake has run this session). It is NOT a synonym for "installed".
type ExtPresence = "unknown" | "present" | "absent";

// The published listing (browser-extension/README.md). The Chrome Web Store is ALWAYS
// the preferred install path — one click, no developer mode, auto-updates, and Google
// has reviewed it — so it is the primary call to action and the zip is only a fallback.
// Baked in as defaults so any deployment gets it without .env plumbing; VITE_* still
// overrides for forks. Note the listing's ?authuser/&hl/&pli query params are dropped:
// hl=de would pin every visitor to German.
const EXT_ID =
    (import.meta.env.VITE_EXT_ID as string | undefined) || "ppnbebgdgijhlkjmlpoamafgbiklmhhk";
const EXT_STORE_URL =
    (import.meta.env.VITE_EXT_STORE_URL as string | undefined) ||
    `https://chromewebstore.google.com/detail/rust+-link-rustplus-mono/${EXT_ID}`;

const UserSettings: React.FC = () => {
    const [open, setOpen] = useState(false);
    const [listenState, setListenState] = useState(false);
    const { savedJson, startListen, getFcmState } = useBots();
    const { token, canInvite, user, clearLocalSession } = useAuth();

    const [savedConfig, setSavedConfig] = useState<SavedConfig | null>(null);
    const [deleteConfirm, setDeleteConfirm] = useState("");
    const [deleting, setDeleting] = useState(false);
    const [deleteError, setDeleteError] = useState<string | null>(null);
    const [regToken, setRegToken] = useState<string | null>(null);
    const [genError, setGenError] = useState(false);
    const [regCopied, setRegCopied] = useState(false);
    const [pairToken, setPairToken] = useState<string | null>(null);
    const [pairError, setPairError] = useState(false);
    const [pairCopied, setPairCopied] = useState(false);
    const [linkState, setLinkState] = useState<LinkState>("idle");
    const [linkError, setLinkError] = useState<string | null>(null);
    const [extPresence, setExtPresence] = useState<ExtPresence>("unknown");
    const loginPopup = useRef<Window | null>(null);

    // Live presence probe. The content script only runs on companion-rust.facepunch.com, so
    // this page can never see the extension directly — but any page may fetch a file the
    // extension declares in web_accessible_resources, and that fetch succeeds ONLY if it is
    // really installed. Re-run on every open, so the badge goes green without having to
    // visit the login page at all.
    //
    // A probe can only ever prove PRESENCE — a failure is not proof of absence:
    //   * the browser isn't Chromium (Firefox serves extensions from
    //     moz-extension://<random-uuid>, so a chrome-extension:// fetch always fails);
    //   * the installed copy is OLDER than 1.3.0 and simply has no present.json to serve
    //     (exactly the state of the 1.2.0 build that is on the Web Store today).
    // Calling either of those "Not installed" would be a confident lie about something we
    // did not actually check — the failure mode this whole change exists to remove. So a
    // failed probe means "unknown", and only a silent login handshake proves absence.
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

    useEffect(() => {
        // Drop the old permanent latch if this browser still carries one, so nobody
        // keeps a stale "installed" flag around forever.
        localStorage.removeItem(STALE_EXT_SEEN_KEY);
    }, []);

    useEffect(() => {
        if (open) probeExtension();
    }, [open, probeExtension]);

    const handleGenerateToken = async () => {
        setGenError(false);
        setRegCopied(false);
        const result = await generateRegistrationToken(token);
        if (result) setRegToken(result);
        else setGenError(true);
    };

    // On success we deliberately do NOT call logout(): the account is gone, so the
    // revoke call it makes would 401 against a user that no longer exists. Clear
    // local state directly instead.
    const handleDeleteAccount = async () => {
        if (!user || deleteConfirm !== user) return;
        setDeleting(true);
        setDeleteError(null);
        const ok = await deleteOwnAccount(token);
        if (ok) {
            clearLocalSession();
        } else {
            setDeleteError("Could not delete the account. Try again in a moment.");
            setDeleting(false);
        }
    };

    const handleGeneratePairToken = async () => {
        setPairError(false);
        setPairCopied(false);
        const result = await generatePairingToken(token);
        if (result) setPairToken(result);
        else setPairError(true);
    };

    // Pull the stored credentials (if any) and listening state from the backend.
    const loadSaved = useCallback(async () => {
        try {
            // The backend derives the tail now — it no longer sends the credentials
            // themselves, so there is nothing here to pick apart.
            const status = await savedJson(token);
            setSavedConfig(status.linked ? { deviceTail: status.deviceTail } : null);
        } catch {
            setSavedConfig(null);
        }
        try {
            setListenState(await getFcmState(token));
        } catch {
            setListenState(false);
        }
    }, [savedJson, getFcmState, token]);

    useEffect(() => {
        if (open) loadSaved();
    }, [open, loadSaved]);

    const toggleListen = async () => {
        if (!savedConfig) return; // need credentials on file to listen
        setListenState(await startListen(token));
    };

    // Sends the captured Steam auth token to the backend, which runs the whole
    // fcm-register (FCM device + Expo token + Rust Companion API) via the bot,
    // stores the credentials and (re)starts the listener.
    const completeLink = useCallback(async (authToken: string) => {
        setLinkState("registering");
        setLinkError(null);
        if (await linkRustPlus(authToken, token)) {
            setLinkState("success");
            await loadSaved();
        } else {
            setLinkState("error");
            setLinkError("Registration failed, try again (a token is only valid for a short while).");
        }
    }, [token, loadSaved]);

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
            if (!answered) setExtPresence("absent");
        }, 6000);
        // popup closed without logging in -> back to idle
        const closedPoll = window.setInterval(() => {
            if (loginPopup.current?.closed) setLinkState("idle");
        }, 1000);
        return () => {
            window.removeEventListener("message", onMessage);
            window.clearInterval(helloTimer);
            window.clearTimeout(hintTimer);
            window.clearInterval(closedPoll);
        };
    }, [linkState, completeLink]);

    const handleLinkRustPlus = () => {
        const popup = window.open(`${RUSTPLUS_LOGIN_ORIGIN}/login`, "rustplus-login", "width=800,height=760");
        if (!popup) {
            setLinkState("error");
            setLinkError("Popup blocked, allow popups for this site and try again.");
            return;
        }
        loginPopup.current = popup;
        setLinkError(null);
        setLinkState("waiting");
    };

    const extPresent = extPresence === "present";

    return (
        <>
            <button className="settings-gear ghost-btn" title="User settings" onClick={() => setOpen(true)}>
                <svg width="17" height="17" viewBox="0 0 478.703 478.703" aria-hidden="true">
                    <path d="M454.2,189.101l-33.6-5.7c-3.5-11.3-8-22.2-13.5-32.6l19.8-27.7c8.4-11.8,7.1-27.9-3.2-38.1l-29.8-29.8 c-5.6-5.6-13-8.7-20.9-8.7c-6.2,0-12.1,1.9-17.1,5.5l-27.8,19.8c-10.8-5.7-22.1-10.4-33.8-13.9l-5.6-33.2 c-2.4-14.3-14.7-24.7-29.2-24.7h-42.1c-14.5,0-26.8,10.4-29.2,24.7l-5.8,34c-11.2,3.5-22.1,8.1-32.5,13.7l-27.5-19.8 c-5-3.6-11-5.5-17.2-5.5c-7.9,0-15.4,3.1-20.9,8.7l-29.9,29.8c-10.2,10.2-11.6,26.3-3.2,38.1l20,28.1 c-5.5,10.5-9.9,21.4-13.3,32.7l-33.2,5.6c-14.3,2.4-24.7,14.7-24.7,29.2v42.1c0,14.5,10.4,26.8,24.7,29.2l34,5.8 c3.5,11.2,8.1,22.1,13.7,32.5l-19.7,27.4c-8.4,11.8-7.1,27.9,3.2,38.1l29.8,29.8c5.6,5.6,13,8.7,20.9,8.7c6.2,0,12.1-1.9,17.1-5.5 l28.1-20c10.1,5.3,20.7,9.6,31.6,13l5.6,33.6c2.4,14.3,14.7,24.7,29.2,24.7h42.2c14.5,0,26.8-10.4,29.2-24.7l5.7-33.6 c11.3-3.5,22.2-8,32.6-13.5l27.7,19.8c5,3.6,11,5.5,17.2,5.5l0,0c7.9,0,15.3-3.1,20.9-8.7l29.8-29.8c10.2-10.2,11.6-26.3,3.2-38.1 l-19.8-27.8c5.5-10.5,10.1-21.4,13.5-32.6l33.6-5.6c14.3-2.4,24.7-14.7,24.7-29.2v-42.1 C478.9,203.801,468.5,191.501,454.2,189.101z M451.9,260.401c0,1.3-0.9,2.4-2.2,2.6l-42,7c-5.3,0.9-9.5,4.8-10.8,9.9 c-3.8,14.7-9.6,28.8-17.4,41.9c-2.7,4.6-2.5,10.3,0.6,14.7l24.7,34.8c0.7,1,0.6,2.5-0.3,3.4l-29.8,29.8c-0.7,0.7-1.4,0.8-1.9,0.8 c-0.6,0-1.1-0.2-1.5-0.5l-34.7-24.7c-4.3-3.1-10.1-3.3-14.7-0.6c-13.1,7.8-27.2,13.6-41.9,17.4c-5.2,1.3-9.1,5.6-9.9,10.8l-7.1,42 c-0.2,1.3-1.3,2.2-2.6,2.2h-42.1c-1.3,0-2.4-0.9-2.6-2.2l-7-42c-0.9-5.3-4.8-9.5-9.9-10.8c-14.3-3.7-28.1-9.4-41-16.8 c-2.1-1.2-4.5-1.8-6.8-1.8c-2.7,0-5.5,0.8-7.8,2.5l-35,24.9c-0.5,0.3-1,0.5-1.5,0.5c-0.4,0-1.2-0.1-1.9-0.8l-29.8-29.8 c-0.9-0.9-1-2.3-0.3-3.4l24.6-34.5c3.1-4.4,3.3-10.2,0.6-14.8c-7.8-13-13.8-27.1-17.6-41.8c-1.4-5.1-5.6-9-10.8-9.9l-42.3-7.2 c-1.3-0.2-2.2-1.3-2.2-2.6v-42.1c0-1.3,0.9-2.4,2.2-2.6l41.7-7c5.3-0.9,9.6-4.8,10.9-10c3.7-14.7,9.4-28.9,17.1-42 c2.7-4.6,2.4-10.3-0.7-14.6l-24.9-35c-0.7-1-0.6-2.5,0.3-3.4l29.8-29.8c0.7-0.7,1.4-0.8,1.9-0.8c0.6,0,1.1,0.2,1.5,0.5l34.5,24.6 c4.4,3.1,10.2,3.3,14.8,0.6c13-7.8,27.1-13.8,41.8-17.6c5.1-1.4,9-5.6,9.9-10.8l7.2-42.3c0.2-1.3,1.3-2.2,2.6-2.2h42.1 c1.3,0,2.4,0.9,2.6,2.2l7,41.7c0.9,5.3,4.8,9.6,10,10.9c15.1,3.8,29.5,9.7,42.9,17.6c4.6,2.7,10.3,2.5,14.7-0.6l34.5-24.8 c0.5-0.3,1-0.5,1.5-0.5c0.4,0,1.2,0.1,1.9,0.8l29.8,29.8c0.9,0.9,1,2.3,0.3,3.4l-24.7,34.7c-3.1,4.3-3.3,10.1-0.6,14.7 c7.8,13.1,13.6,27.2,17.4,41.9c1.3,5.2,5.6,9.1,10.8,9.9l42,7.1c1.3,0.2,2.2,1.3,2.2,2.6v42.1H451.9z"></path>
                    <path d="M239.4,136.001c-57,0-103.3,46.3-103.3,103.3s46.3,103.3,103.3,103.3s103.3-46.3,103.3-103.3S296.4,136.001,239.4,136.001 z M239.4,315.601c-42.1,0-76.3-34.2-76.3-76.3s34.2-76.3,76.3-76.3s76.3,34.2,76.3,76.3S281.5,315.601,239.4,315.601z"></path>
                </svg>
            </button>

            {open && (
                <div className="modal-backdrop" onClick={() => setOpen(false)}>
                    <div className="settings-modal user-settings-modal" onClick={(e) => e.stopPropagation()}>
                        <button className="close-button" onClick={() => setOpen(false)}>×</button>
                        <div className="bot-settings-header">
                            <h2>User Settings</h2>
                        </div>

                        {/* Shown to anyone actually holding the grant, not only to
                            admins — the owner can hand "Invites" to a regular
                            account from the admin panel, and this is where that
                            person then uses it. canInvite covers admins too (admin
                            implies every operator permission, backend-side). */}
                        {canInvite && (
                            <section className="settings-card">
                                <h3>Invite codes</h3>
                                <div className="cred-sub">
                                    Sign-ups are invite-only. Each link admits one account and
                                    expires in 24 hours.
                                </div>
                                <button className="primary-btn" onClick={handleGenerateToken}>
                                    Generate invite link
                                </button>
                                {regToken && (
                                    <div
                                        className="token-box"
                                        title="Click to copy"
                                        onClick={async () =>
                                            setRegCopied(await copyText(inviteLink(regToken)))
                                        }
                                    >
                                        <code>{inviteLink(regToken)}</code>
                                        <span className="token-hint">
                                            {regCopied
                                                ? "Copied to clipboard ✓"
                                                : "Send this to the new user, click to copy. The code travels in the link, so all they do is sign in through Steam."}
                                        </span>
                                    </div>
                                )}
                                {genError && <p className="settings-error">Could not generate a code.</p>}
                            </section>
                        )}

                        <section className="settings-card">
                            <h3>Link Discord</h3>
                            <button className="primary-btn" onClick={handleGeneratePairToken}>
                                Generate Discord Pairing Token
                            </button>
                            {pairToken && (
                                <div
                                    className="token-box"
                                    title="Click to copy"
                                    onClick={async () => setPairCopied(await copyText(pairToken))}
                                >
                                    <code>{pairToken}</code>
                                    <span className="token-hint">
                                        {pairCopied
                                            ? "Copied to clipboard ✓"
                                            : <>In Discord, send <code>!pair {pairToken}</code>, expires in 10 min, one use.</>}
                                    </span>
                                </div>
                            )}
                            {pairError && <p className="settings-error">Could not generate a pairing token.</p>}
                        </section>

                        <section className="settings-card">
                            <h3>Rust+ Credentials</h3>

                            {savedConfig ? (
                                <div className="cred-status saved">
                                    <span className="cred-dot" />
                                    <div>
                                        <strong>Credentials stored</strong>
                                        <div className="cred-sub">
                                            {savedConfig.deviceTail
                                                ? `Paired device ••••${savedConfig.deviceTail}`
                                                : "FCM credentials on file for your account"}
                                        </div>
                                    </div>
                                </div>
                            ) : (
                                <div className="cred-status empty">
                                    <span className="cred-dot" />
                                    <div>
                                        <strong>No credentials yet</strong>
                                        <div className="cred-sub">Link your Rust+ account to pair servers & receive alarms.</div>
                                    </div>
                                </div>
                            )}

                            <button
                                className="primary-btn accent"
                                onClick={handleLinkRustPlus}
                                disabled={linkState === "waiting" || linkState === "registering"}
                            >
                                {linkState === "waiting"
                                    ? "Waiting for Steam login…"
                                    : linkState === "registering"
                                        ? "Registering with Rust+…"
                                        : savedConfig
                                            ? "Re-link with Rust+ (Steam)"
                                            : "Link with Rust+ (Steam)"}
                            </button>
                            {linkState === "waiting" && extPresence === "absent" && (
                                <p className="settings-error">
                                    Extension didn't answer, add it from the Chrome Web Store (button below),
                                    then try again.
                                </p>
                            )}
                            {linkState === "success" && (
                                <div className="cred-sub">✔ Linked, credentials saved and listener started.</div>
                            )}
                            {linkState === "error" && linkError && (
                                <p className="settings-error">{linkError}</p>
                            )}

                            {/* Status + the ONE thing to do about it. When the extension isn't
                                there, the Web Store link sits right next to the grey status
                                text: one click, no developer mode, Google-reviewed, and it
                                auto-updates. The zip below is the fallback, not the offer. */}
                            <div className={`cred-status ${extPresent ? "saved" : "empty"}`}>
                                <span className="cred-dot" />
                                <strong>Rust+ Link extension</strong>
                                <span className={`ext-state ${extPresent ? "on" : "off"}`}>
                                    {extPresence === "present"
                                        ? "Active"
                                        : extPresence === "absent"
                                            ? "Not installed"
                                            : "Not detected"}
                                </span>
                                {!extPresent && (
                                    <a className="ext-dl" href={EXT_STORE_URL} target="_blank" rel="noreferrer">
                                        Add to Chrome
                                    </a>
                                )}
                            </div>
                            {extPresence === "unknown" && (
                                <div className="cred-sub">
                                    Couldn't detect it from this page, if you have it, “Link with Rust+” still
                                    works and confirms it during login.
                                </div>
                            )}

                            {/* Always reachable, in every state. Hiding this behind a cached
                                "installed" flag is exactly what left an uninstalled extension
                                with no way back to the download. Collapsed, not absent, and
                                deliberately NOT the headline: the store link above is. */}
                            <details className="install-fold">
                                <summary>Manual install (no Web Store)</summary>
                                <ol className="install-steps">
                                    <li>
                                        <a href="/rustplus-link-extension.zip" download>Download the extension</a>{" "}
                                        and unzip it.
                                    </li>
                                    <li>
                                        Open <code>chrome://extensions</code> and turn on <strong>Developer mode</strong>.
                                    </li>
                                    <li>
                                        Click <strong>Load unpacked</strong> and pick the unzipped folder.
                                    </li>
                                </ol>
                            </details>
                        </section>

                        <section className="settings-card listener-card">
                            <div>
                                <h3 className="listener-title">Notification Listener</h3>
                                <div className="cred-sub">
                                    {!savedConfig
                                        ? "Link Rust+ to enable"
                                        : listenState
                                            ? "Listening for pairings & alarms (stays on, survives restarts)"
                                            : "Off, no pairing or raid alerts until turned back on"}
                                </div>
                            </div>
                            <Switch isOn={listenState} onToggle={toggleListen} disabled={!savedConfig} />
                        </section>

                        {/* Self-serve erasure. Required for a service holding Steam ids,
                            chat transcripts and live Rust+ credentials, and it has to be
                            reachable by the user, not only by asking an operator. Guarded
                            by typing the username rather than an "are you sure?": this
                            deletes every server, transcript and credential, permanently. */}
                        <section className="settings-card danger-card">
                            <h3 className="listener-title">Delete account</h3>
                            <div className="cred-sub">
                                Removes your account, all your servers and their chat history, and your
                                stored Rust+ credentials. This cannot be undone.
                            </div>
                            {deleteError && <p className="login-error">{deleteError}</p>}
                            <input
                                className="field"
                                type="text"
                                value={deleteConfirm}
                                onChange={e => setDeleteConfirm(e.target.value)}
                                placeholder={`Type "${user ?? "your username"}" to confirm`}
                                autoComplete="off"
                            />
                            <button
                                className="btn danger block"
                                type="button"
                                disabled={deleting || !user || deleteConfirm !== user}
                                onClick={handleDeleteAccount}
                            >
                                {deleting ? "Deleting…" : "Delete my account permanently"}
                            </button>
                        </section>
                    </div>
                </div>
            )}
        </>
    );
};

export default UserSettings;
