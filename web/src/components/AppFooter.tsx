import React from "react";
import { Link } from "react-router-dom";
import { DISCORD_COMMUNITY_URL } from "../links";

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
            <span className="site-footer-sep" aria-hidden="true">·</span>
            <Link to="/privacy">Privacy</Link>
            <span className="site-footer-sep" aria-hidden="true">·</span>
            <Link to="/impressum">Impressum</Link>
        </nav>
    </footer>
);

export default AppFooter;
