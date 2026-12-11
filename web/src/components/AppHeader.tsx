import React, { useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import UserSettings from "./UserSettings";
import DiscordMark from "./DiscordMark";
import { useAuth } from "../context/AuthContext";
import { useBots } from "../context/BotsContext";
import { getSystemStatus } from "../services/botservices";
import { DISCORD_COMMUNITY_URL } from "../links";

// The one top bar. Every page renders THIS — the differences between pages are
// slots, not separate headers: brand | identity | status | nav | user | gear,
// split by slim centered dividers, and the shared nav links highlight
// whichever page is open. Page-specific controls don't live in the bar
// anymore: they render in the left rail below it, and Log out always sits in
// the right rail (the "App Header" design handoff moved both out of the bar).
// The one exception is `identAction`: a single link beside the name, asked
// for by the owner on 2026-12-11 for a server's Camera view.
//
// Self-contained on purpose: auth, the bot list and the node-bot runtime poll
// all come from here, so any page gets the identical bar by rendering it.
// Layout lives in App.css under "Top bar" / "Page scaffolding".

const STATUS_POLL_MS = 5000;

interface AppHeaderProps {
    /** Headline: server name, bot name, or what this page is. */
    identName?: string;
    /** Mono subline under it — counts, address, wipe/seed, the pop meter. */
    identSub?: React.ReactNode;
    /** One link that belongs to the thing named here, centred between the name and the status
     *  (a server's Camera view). The only page control inside the bar. */
    identAction?: React.ReactNode;
    /** Small uppercase tag next to the wordmark (e.g. "Admin"). */
    badge?: string;
    /** Overrides the runtime caption when the page has a better health signal
     *  (the live view's socket state, a bot's running state). */
    status?: React.ReactNode;
    /** Page-specific controls — rendered in the rail below the bar, left. */
    actions?: React.ReactNode;
}

const AppHeader: React.FC<AppHeaderProps> = ({
    identName,
    identSub,
    identAction,
    badge,
    status,
    actions,
}) => {
    const { user, token, isSystemAdmin, logout } = useAuth();
    const { systemStatus, setSystemStatus } = useBots();
    const navigate = useNavigate();
    const { pathname } = useLocation();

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

    // A server's live view belongs to Dashboard: that's where you came from.
    const onDashboard = pathname === "/dashboard" || pathname.startsWith("/servers");
    const onDocs = pathname.startsWith("/docs");
    const onAdmin = pathname.startsWith("/admin");

    return (
        <>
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
                <div className="hdr-divider" />
                <div className="hdr-ident">
                    <div className="hdr-ident-text">
                        {identName && (
                            <div className="hdr-ident-name" title={identName}>{identName}</div>
                        )}
                        {identSub && <div className="hdr-ident-sub">{identSub}</div>}
                    </div>
                    {identAction && <div className="hdr-ident-action">{identAction}</div>}
                </div>
                {status ?? (
                    <div
                        className={`status-pill ${systemStatus ? "ok" : "down"}`}
                        title={
                            systemStatus
                                ? "Bot service is up and reachable"
                                : "Bot service is down, bots can't run right now"
                        }
                    >
                        <span className="status-pill-dot" />
                        {systemStatus ? "SERVICE LIVE" : "SERVICE DOWN"}
                    </div>
                )}
                <div className="hdr-divider" />
                <nav className="hdr-nav">
                    <button
                        className={`hdr-link${onDashboard ? " active" : ""}`}
                        type="button"
                        onClick={() => navigate("/dashboard")}
                    >
                        Dashboard
                    </button>
                    <button
                        id="docs-link"
                        className={`hdr-link${onDocs ? " active" : ""}`}
                        type="button"
                        onClick={() => navigate("/docs")}
                        title="What the bot can do and how to use it"
                    >
                        Documentation
                    </button>
                    {/* The one nav item that leaves the app, so it is an anchor
                        and not a route button. Blurple + the mark says where it
                        goes before the word is read; everything else about it is
                        the plain .hdr-link (no box, no underline). */}
                    <a
                        id="discord-link"
                        className="hdr-link discord"
                        href={DISCORD_COMMUNITY_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        // The label is hidden on phones (App.css), where the mark
                        // is aria-hidden — without this the link would have no
                        // accessible name at exactly that width.
                        aria-label="Discord"
                        title="Join the Rustbot community Discord: support, announcements and downtime notices"
                    >
                        <DiscordMark size={14} />
                        <span>Discord</span>
                    </a>
                    {isSystemAdmin && (
                        <button
                            id="admin-link"
                            className={`hdr-link admin${onAdmin ? " active" : ""}`}
                            type="button"
                            onClick={() => navigate("/admin")}
                            title="System admin panel"
                        >
                            Admin
                        </button>
                    )}
                </nav>
                <div className="hdr-divider" />
                {user && (
                    <div className="hdr-user">
                        <span className="hdr-user-name">{user}</span>
                    </div>
                )}
                <UserSettings />
            </header>
            <div className="hdr-rail left">{actions}</div>
            <div className="hdr-rail right">
                <button id="logout" className="ghost-btn" type="button" onClick={logout}>
                    Log out
                </button>
            </div>
        </>
    );
};

export default AppHeader;
