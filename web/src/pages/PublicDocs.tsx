import React from "react";
import { DocsBody } from "./Docs";
import { PublicBar, PublicFoot } from "../marketing/PublicChrome";
import { useSeoHead } from "../marketing/MarketingPage";
import { PUBLIC_PAGES } from "../marketing/pages";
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

            {/* No "Get access" call to action, even with sign-ups open
                (2026-08-13): this is a command reference. The list is useful to
                someone who already has an account and honest to someone who
                does not. */}
            <PublicFoot />
        </div>
    );
};

export default PublicDocs;
