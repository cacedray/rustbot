import React, { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import UserSettings from "./UserSettings";
import { useAuth } from "../context/AuthContext";
import { useBots } from "../context/BotsContext";
import { getSystemStatus } from "../services/botservices";

// The one top bar. Every page renders THIS — the differences between pages are
// slots, not separate headers: what the page is about (ident), an optional
// badge, whatever live meter the page owns (center), a status pill, and the
// page's own buttons ahead of the shared cluster (Docs · Admin · gear · out).
//
// Self-contained on purpose: auth, the bot list and the node-bot runtime poll
// all come from here, so any page gets the identical bar by rendering it.
// Layout lives in App.css under "Top bar"; the live server view is where this
// shape came from, so /servers/:botId is just another caller.

const STATUS_POLL_MS = 5000;

interface AppHeaderProps {
    /** Headline: server name, bot name, or what this page is. */
    identName?: string;
    /** Mono subline under it — counts, address, wipe/seed. */
    identSub?: React.ReactNode;
    /** Small uppercase tag next to the wordmark (e.g. "Admin"). */
    badge?: string;
    /** Page-owned meter that sits before the status pill (population bar). */
    center?: React.ReactNode;
    /** Overrides the runtime pill when the page has a better health signal
     *  (the live view's socket state, a bot's running state). */
    status?: React.ReactNode;
    /** Page-specific buttons, rendered ahead of the user cluster. */
    actions?: React.ReactNode;
    /** Admin pages already have their own way back — no point linking to /admin. */
    hideAdminLink?: boolean;
}

const AppHeader: React.FC<AppHeaderProps> = ({
    identName,
    identSub,
    badge,
    center,
    status,
    actions,
    hideAdminLink = false,
}) => {
    const { user, token, isSystemAdmin, logout } = useAuth();
    const { systemStatus, setSystemStatus } = useBots();
    const navigate = useNavigate();

    // Is the node-bot runtime up? The header owns the poll, so the answer is on
    // screen wherever you are — and the bot list reads the same context value.
    useEffect(() => {
        let active = true;
        const pollStatus = async () => {
            const running = await getSystemStatus(token);
            if (active) setSystemStatus(running);
        };
        pollStatus();
        const statusTimer = setInterval(pollStatus, STATUS_POLL_MS);
        return () => {
            active = false;
            clearInterval(statusTimer);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [token]);

    return (
        <header className="topbar">
            <button
                className="brand"
                type="button"
                onClick={() => navigate("/dashboard")}
                title="Back to the dashboard"
            >
                <div className="brand-mark">R</div>
                <span className="brand-word">RUSTBOT</span>
            </button>
            {badge && <span className="hdr-badge">{badge}</span>}
            {identName && (
                <>
                    <div className="hdr-divider" />
                    <div className="hdr-ident">
                        <span className="hdr-ident-name" title={identName}>{identName}</span>
                        {identSub && <span className="hdr-ident-sub">{identSub}</span>}
                    </div>
                </>
            )}
            <div className="hdr-spacer" />
            {center}
            {status ?? (
                <div
                    className={`status-pill ${systemStatus ? "ok" : "down"}`}
                    title={systemStatus ? "Bot runtime is connected" : "Bot runtime is offline"}
                >
                    <span className="status-pill-dot" />
                    {systemStatus ? "BOT ONLINE" : "BOT OFFLINE"}
                </div>
            )}
            <div className="hdr-user">
                {actions}
                {user && <span className="hdr-user-name">{user}</span>}
                <button
                    id="docs-link"
                    className="ghost-btn"
                    type="button"
                    onClick={() => navigate("/docs")}
                    title="What the bot can do and how to use it"
                >
                    Docs
                </button>
                {isSystemAdmin && !hideAdminLink && (
                    <button
                        id="admin-link"
                        className="ghost-btn"
                        type="button"
                        onClick={() => navigate("/admin")}
                        title="System admin panel"
                    >
                        Admin
                    </button>
                )}
                <UserSettings />
                <button id="logout" className="ghost-btn" type="button" onClick={logout}>
                    Log out
                </button>
            </div>
        </header>
    );
};

export default AppHeader;
