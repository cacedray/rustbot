import { useState, useEffect, useCallback } from "react";
import { useBots } from "../context/BotsContext";
import { useAuth } from "../context/AuthContext";
import { generateRegistrationToken, generatePairingToken } from "../services/botservices";
import Switch from "./Switch";

type SavedConfig = { deviceTail: string | null };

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

    const formatSize = (bytes: number) =>
        bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;

    return (
        <>
            <button className="settings-gear" title="User settings" onClick={() => setOpen(true)}>
                ⚙️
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
                                        <div className="cred-sub">Upload a config to pair servers & receive alarms.</div>
                                    </div>
                                </div>
                            )}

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
                                        <span className="dropzone-meta">.json from rustplus.js fcm-register</span>
                                    </>
                                )}
                            </label>

                            <button className="primary-btn" onClick={handleUpload} disabled={!selectedFile}>
                                {savedConfig ? "Update Credentials" : "Upload Credentials"}
                            </button>
                        </section>

                        <section className="settings-card listener-card">
                            <div>
                                <h3 className="listener-title">Notification Listener</h3>
                                <div className="cred-sub">
                                    {!savedConfig
                                        ? "Upload credentials to enable"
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
