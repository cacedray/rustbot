import React from "react";

// The one bottom bar, mirroring AppHeader: every page renders THIS as the last
// child of .content, and it spans the full width under the content column.
//
// The Facepunch line is the reason this exists at all. RUST is Facepunch's
// registered trademark and their ToS forbids using their names commercially
// without permission; a visible "not affiliated" notice is the standard
// mitigation every other Rust+ companion service ships. It has to be on EVERY
// page — a disclaimer only the logged-in dashboard shows is one most visitors
// never see.
//
// Layout lives in App.css under "Site footer".

// Public community server. Overridable like the bot's OAuth invite on Dashboard.
const DISCORD_COMMUNITY_URL =
    import.meta.env.VITE_DISCORD_COMMUNITY_URL || "https://discord.gg/pFKrcQkKE2";

// In the design handoff, off until the pages behind them exist — a footer link
// that 404s on every page is worse than one link fewer. Set either of these
// (or the VITE_ overrides) and that half of the pair appears.
const PRIVACY_URL = import.meta.env.VITE_PRIVACY_URL || "";
const TERMS_URL = import.meta.env.VITE_TERMS_URL || "";

const AppFooter: React.FC = () => (
    <footer className="site-footer">
        <div className="site-footer-note">
            <span className="brand-mark sm" aria-hidden="true">R</span>
            <span>Not affiliated with or endorsed by Facepunch Studios</span>
        </div>
        <nav className="site-footer-nav">
            <a
                href={DISCORD_COMMUNITY_URL}
                target="_blank"
                rel="noopener noreferrer"
                title="Support, announcements and downtime notices"
            >
                <span className="site-footer-dot" aria-hidden="true" />
                Discord support
            </a>
            {PRIVACY_URL && (
                <>
                    <span className="site-footer-sep" aria-hidden="true">·</span>
                    <a href={PRIVACY_URL}>Privacy</a>
                </>
            )}
            {TERMS_URL && (
                <>
                    <span className="site-footer-sep" aria-hidden="true">·</span>
                    <a href={TERMS_URL}>Terms</a>
                </>
            )}
        </nav>
    </footer>
);

export default AppFooter;
