import React from "react";
import { Link } from "react-router-dom";
import { DocsBody } from "./Docs";
import { PublicBar, PublicFoot } from "../marketing/PublicChrome";
import { useSeoHead } from "../marketing/MarketingPage";
import { PUBLIC_PAGES } from "../marketing/pages";
import { DISCORD_COMMUNITY_URL } from "../links";
import "../landing.css";

// The command reference, public and prerendered, at /rust-plus-bot-commands.
//
// Same body as the signed-in /docs (one source, see Docs.tsx), different
// furniture: the landing bar and footer instead of the app header, because a
// stranger arriving from a search result has no dashboard, no service pill and
// nothing to log out of.
//
// The signed-in /docs keeps its own URL and its own chrome. That page is not
// crawlable (it is behind ProtectedRoute), so the two never compete in search.

const page = PUBLIC_PAGES.find((p) => p.slug === "rust-plus-bot-commands")!;

const PublicDocs: React.FC = () => {
    useSeoHead(page);
    return (
        <div className="lp mk">
            <PublicBar />
            <main className="docs-page mk-docs">
                <DocsBody />
            </main>

            <section className="lp-cta">
                <div className="lp-wrap lp-cta-inner">
                    <h2>Get access</h2>
                    <p>
                        Every command above is free during beta. Join the community Discord
                        and ask for access, and you will be approved.
                    </p>
                    <div className="lp-cta-actions">
                        <a
                            className="lp-btn accent"
                            href={DISCORD_COMMUNITY_URL}
                            target="_blank"
                            rel="noopener noreferrer"
                        >
                            Join the Discord
                        </a>
                        <Link className="lp-btn" to="/">
                            See what it does
                        </Link>
                    </div>
                </div>
            </section>

            <PublicFoot />
        </div>
    );
};

export default PublicDocs;
