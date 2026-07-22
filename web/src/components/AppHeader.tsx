import React from "react";
import { useNavigate } from "react-router-dom";
import UserSettings from "./UserSettings";
import { useAuth } from "../context/AuthContext";

// The one top bar. Every page renders THIS — the differences between pages are
// slots, not separate headers: what the page is about (ident), an optional
// badge, whatever live meter the page owns (center), a status pill, and the
// page's own buttons ahead of the shared user cluster (Admin · gear · log out).
//
// Layout and styling live in App.css under "Top bar"; the live server view was
// where this shape came from, so /servers/:botId is just another caller.

interface AppHeaderProps {
    /** Headline: server name, bot name, or what this page is. */
    identName?: string;
    /** Mono subline under it — counts, address, wipe/seed. */
    identSub?: React.ReactNode;
    /** Small uppercase tag next to the wordmark (e.g. "Admin"). */
    badge?: string;
    /** Page-owned meter that sits before the status pill (population bar). */
    center?: React.ReactNode;
    /** Status pill for this page's data path. */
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
    const { user, isSystemAdmin, logout } = useAuth();
    const navigate = useNavigate();

    return (
        <header className="topbar">
            <div className="brand">
                <div className="brand-mark">R</div>
                <span className="brand-word">RUSTBOT</span>
            </div>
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
            {status}
            <div className="hdr-user">
                {actions}
                {user && <span className="hdr-user-name">{user}</span>}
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
