import React from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import DiscordMark from "../components/DiscordMark";
import { DISCORD_COMMUNITY_URL } from "../links";
import { MARKETING_PAGES } from "./pages";

// The bar and footer every PUBLIC page wears: the landing page, the marketing
// pages and the public command reference. Lifted out of Landing.tsx rather than
// copied, because the alternative is two bars that drift the first time a nav
// item changes.
//
// Deliberately NOT AppHeader: that one carries SERVICE LIVE, the signed-in
// user, Log out and the admin link, which is the wrong furniture entirely for a
// stranger arriving from a search result.

/** Anchor links only make sense on the landing page itself. */
export const PublicBar: React.FC<{ sectionLinks?: boolean }> = ({ sectionLinks = false }) => {
    const { isAuthenticated } = useAuth();
    return (
        <header className="lp-bar">
            <div className="lp-bar-inner">
                {sectionLinks ? (
                    <a className="lp-brand" href="#top">
                        <div className="brand-mark">R</div>
                        <span className="brand-word">RUSTBOT</span>
                    </a>
                ) : (
                    <Link className="lp-brand" to="/">
                        <div className="brand-mark">R</div>
                        <span className="brand-word">RUSTBOT</span>
                    </Link>
                )}
                <div className="hdr-divider" />
                <nav className="lp-nav">
                    {sectionLinks ? (
                        <>
                            <a href="#features">Features</a>
                            <a href="#live">Live view</a>
                            <a href="#setup">Setup</a>
                        </>
                    ) : (
                        <>
                            <Link to="/">Home</Link>
                            <Link to="/rust-plus-bot-commands">Commands</Link>
                            <Link to="/free-rust-plus-discord-bot">Access</Link>
                        </>
                    )}
                    {/* Same treatment as the signed-in header's nav: the mark
                        plus the word, in blurple, so the one link that leaves
                        the site announces where it goes. */}
                    <a
                        className="lp-nav-discord"
                        href={DISCORD_COMMUNITY_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                    >
                        <DiscordMark size={14} />
                        <span>Discord</span>
                    </a>
                </nav>
                <div className="lp-bar-spacer" />
                <div className="lp-bar-actions">
                    {/* One action in the bar, kept deliberately quiet even with
                        sign-ups open (2026-08-13): Log in is also where a first
                        sign-up starts (Steam sign-in, then pick a username), so
                        a louder "Sign up free" button would add pitch, not a
                        path. */}
                    {isAuthenticated ? (
                        <Link className="lp-btn accent sm" to="/dashboard">
                            Open dashboard
                        </Link>
                    ) : (
                        <Link className="lp-bar-signin" to="/login">
                            Log in
                        </Link>
                    )}
                </div>
            </div>
        </header>
    );
};

// Every public page links to every other one. That is not decoration: a page
// nothing links to is a page a crawler reaches only through the sitemap, and
// a reader reaches not at all.
export const PublicFoot: React.FC = () => (
    <div className="lp-wrap">
        <nav className="lp-foot-map" aria-label="Pages">
            <Link to="/">Home</Link>
            {MARKETING_PAGES.map((page) => (
                <Link key={page.slug} to={`/${page.slug}`}>
                    {page.navLabel}
                </Link>
            ))}
        </nav>
        <footer className="lp-foot">
            <div className="lp-foot-brand">
                <span className="brand-mark sm" aria-hidden="true">
                    R
                </span>
                <span>Not affiliated with or endorsed by Facepunch Studios</span>
            </div>
            <nav className="lp-foot-links">
                <a href={DISCORD_COMMUNITY_URL} target="_blank" rel="noopener noreferrer">
                    Discord
                </a>
                <Link to="/privacy">Privacy</Link>
                <Link to="/impressum">Impressum</Link>
                <Link to="/login">Log in</Link>
            </nav>
        </footer>
    </div>
);
