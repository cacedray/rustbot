import { useState, useEffect, useCallback, useRef } from "react";
import { useBots } from "../context/BotsContext";
import { useAuth } from "../context/AuthContext";
import { generateRegistrationToken, generatePairingToken, linkRustPlus } from "../services/botservices";
import Switch from "./Switch";

type SavedConfig = { deviceTail: string | null };
type LinkState = "idle" | "waiting" | "registering" | "success" | "error";

const RUSTPLUS_LOGIN_ORIGIN = "https://companion-rust.facepunch.com";

// Set (with a timestamp) the first time the extension answers the handshake, so
// "installed" survives reloads. Purely informational — never trusted for logic.
const EXT_SEEN_KEY = "rustplusLinkExtensionSeen";

const UserSettings: React.FC = () => {
    const [open, setOpen] = useState(false);
    const [listenState, setListenState] = useState(false);
    const { uploadJson, savedJson, startListen, getFcmState } = useBots();
    const { token, isAdmin } = useAuth();

    const [selectedFile, setSelectedFile] = useState<File | null>(null);
    const [savedConfig, setSavedConfig] = useState<SavedConfig | null>(null);
    const [regToken, setRegToken] = useState<string | null>(null);
    const [genError, setGenError] = useState(false);
    const [pairToken, setPairToken] = useState<string | null>(null);
    const [pairError, setPairError] = useState(false);
    const [linkState, setLinkState] = useState<LinkState>("idle");
    const [linkError, setLinkError] = useState<string | null>(null);
    const [manualToken, setManualToken] = useState("");
    const [extSeen, setExtSeen] = useState<boolean>(() => !!localStorage.getItem(EXT_SEEN_KEY));
    const [extLive, setExtLive] = useState(false);
    const [extHint, setExtHint] = useState(false);
    const loginPopup = useRef<Window | null>(null);

    const handleGenerateToken = async () => {
        setGenError(false);
        const result = await generateRegistrationToken(token);
        if (result) setRegToken(result);
        else setGenError(true);
    };

    const handleGeneratePairToken = async () => {
        setPairError(false);
        const result = await generatePairingToken(token);
        if (result) setPairToken(result);
        else setPairError(true);
    };

    // Pull the stored credentials (if any) and listening state from the backend.
    const loadSaved = useCallback(async () => {
        try {
            const raw: unknown = await savedJson(token);
            const cfg = typeof raw === "string" ? JSON.parse(raw) : raw;
            const androidId: string | undefined = cfg?.fcm_credentials?.gcm?.androidId;
            setSavedConfig({ deviceTail: androidId ? androidId.slice(-4) : null });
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

    const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
        setSelectedFile(e.target.files?.[0] || null);
    };

    const handleUpload = () => {
        if (!selectedFile) return;
        const reader = new FileReader();
        reader.onload = async () => {
            await uploadJson(reader.result as string, token);
            setSelectedFile(null);
            loadSaved();
        };
        reader.readAsText(selectedFile);
    };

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
            setManualToken("");
            setLinkState("success");
            await loadSaved();
        } else {
            setLinkState("error");
            setLinkError("Registration failed — try again (a token is only valid for a short while).");
        }
    }, [token, loadSaved]);

    // While a login popup is open, wait for the browser extension to hand the
    // auth token back via postMessage (see browser-extension/shim.js). A repeated
    // "hello" handshake tells the shim which origin to deliver the token to; its
    // "ready" reply doubles as presence detection for the extension.
    useEffect(() => {
        if (linkState !== "waiting") return;
        const onMessage = (e: MessageEvent) => {
            if (e.origin !== RUSTPLUS_LOGIN_ORIGIN) return;
            const data = e.data as { source?: string; token?: string; ready?: boolean };
            if (data?.source !== "rustplus-mono-link") return;
            if (data.ready) {
                setExtLive(true);
                setExtSeen(true);
                localStorage.setItem(EXT_SEEN_KEY, String(Date.now()));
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
        // No "ready" after a few seconds -> the extension is probably missing.
        const hintTimer = window.setTimeout(() => setExtHint(true), 6000);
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
            setLinkError("Popup blocked — allow popups for this site and try again.");
            return;
        }
        loginPopup.current = popup;
        setLinkError(null);
        setExtLive(false);
        setExtHint(false);
        setLinkState("waiting");
    };

    const formatSize = (bytes: number) =>
        bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;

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

                        {isAdmin && (
                            <section className="settings-card">
                                <h3>User Management</h3>
                                <button className="primary-btn" onClick={handleGenerateToken}>
                                    Generate Registration Token
                                </button>
                                {regToken && (
                                    <div
                                        className="token-box"
                                        title="Click to copy"
                                        onClick={() => navigator.clipboard?.writeText(regToken)}
                                    >
                                        <code>{regToken}</code>
                                        <span className="token-hint">Share with the new user — click to copy.</span>
                                    </div>
                                )}
                                {genError && <p className="settings-error">Could not generate a token.</p>}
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
                                    onClick={() => navigator.clipboard?.writeText(pairToken)}
                                >
                                    <code>{pairToken}</code>
                                    <span className="token-hint">
                                        In Discord, send <code>!pair {pairToken}</code> — expires in 10 min, one use.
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
                            <div className="cred-sub">
                                Sign in through the popup — needs the one-time <strong>Rust+ Link</strong> browser
                                extension (below).
                            </div>
                            {linkState === "waiting" && extHint && !extLive && (
                                <p className="settings-error">
                                    Extension not detected in the login window — install it below and reopen the
                                    popup, or paste the token manually.
                                </p>
                            )}
                            {linkState === "success" && (
                                <div className="cred-sub">✔ Linked — credentials saved and listener started.</div>
                            )}
                            {linkState === "error" && linkError && (
                                <p className="settings-error">{linkError}</p>
                            )}
                            {(linkState === "waiting" || linkState === "error") && (
                                <div className="manual-token-row">
                                    <input
                                        className="manual-token-input"
                                        type="text"
                                        placeholder="…or paste the token from the popup"
                                        value={manualToken}
                                        onChange={(e) => setManualToken(e.target.value)}
                                    />
                                    <button
                                        className="primary-btn"
                                        disabled={!manualToken.trim()}
                                        onClick={() => completeLink(manualToken.trim())}
                                    >
                                        Use token
                                    </button>
                                </div>
                            )}

                            <div className={`cred-status ${extLive || extSeen ? "saved" : "empty"}`}>
                                <span className="cred-dot" />
                                <div>
                                    <strong>Rust+ Link extension</strong>
                                    <div className="cred-sub">
                                        {extLive
                                            ? "Detected in the login popup ✔"
                                            : extSeen
                                                ? "Detected on an earlier link from this browser"
                                                : "Not detected yet — it only runs on the Rust+ login page"}
                                    </div>
                                </div>
                                <a className="ext-dl" href="/rustplus-link-extension.zip" download>
                                    Download
                                </a>
                            </div>
                            <div className="cred-sub">
                                Install once: unzip → <code>chrome://extensions</code> → Developer mode →
                                Load unpacked. Re-load it there after updates.
                            </div>

                            {/* Manual config.json upload — shelved in favor of the link flow,
                                kept for debugging. */}
                            <details className="advanced-tools">
                                <summary>Advanced: manual credentials upload (debug)</summary>
                                <input
                                    id="cred-file-input"
                                    type="file"
                                    accept=".json"
                                    onChange={handleFileSelect}
                                    hidden
                                />
                                <label htmlFor="cred-file-input" className="dropzone">
                                    {selectedFile ? (
                                        <>
                                            <span className="dropzone-name">{selectedFile.name}</span>
                                            <span className="dropzone-meta">{formatSize(selectedFile.size)} · click to change</span>
                                        </>
                                    ) : (
                                        <>
                                            <span className="dropzone-name">{savedConfig ? "Replace config file" : "Select config file"}</span>
                                            <span className="dropzone-meta">manual fallback: .json from rustplus.js fcm-register</span>
                                        </>
                                    )}
                                </label>

                                <button className="primary-btn" onClick={handleUpload} disabled={!selectedFile}>
                                    {savedConfig ? "Update Credentials" : "Upload Credentials"}
                                </button>
                            </details>
                        </section>

                        <section className="settings-card listener-card">
                            <div>
                                <h3 className="listener-title">Notification Listener</h3>
                                <div className="cred-sub">
                                    {!savedConfig
                                        ? "Link Rust+ to enable"
                                        : listenState
                                            ? "Listening for pairings & alarms"
                                            : "Currently off"}
                                </div>
                            </div>
                            <Switch isOn={listenState} onToggle={toggleListen} disabled={!savedConfig} />
                        </section>
                    </div>
                </div>
            )}
        </>
    );
};

export default UserSettings;
