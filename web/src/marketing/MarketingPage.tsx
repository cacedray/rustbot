import React, { useEffect } from "react";
import { PublicBar, PublicFoot } from "./PublicChrome";
import type { Block, PublicPage } from "./pages";
import "../landing.css";

// One shell for every block-driven public page. The pages themselves are data
// (marketing/pages.tsx); this file is the only place their look is decided, so
// they cannot drift apart from each other or from the landing page's design
// tokens — everything below reuses the lp-* vocabulary in landing.css.

/**
 * Keeps the head correct after a CLIENT-side navigation. The prerendered HTML
 * already carries the right tags for a cold load (that is the whole point of
 * prerendering); this is for the case where a visitor arrives on one page and
 * clicks through to another without a page load.
 */
export const useSeoHead = (page: PublicPage) => {
    useEffect(() => {
        document.title = page.title;
        const set = (selector: string, attr: string, value: string) => {
            const el = document.head.querySelector(selector);
            if (el) el.setAttribute(attr, value);
        };
        set('meta[name="description"]', "content", page.description);
        set('meta[property="og:description"]', "content", page.description);
        set('meta[property="og:title"]', "content", page.title);
        const url = `https://rustbot.ccdray.com/${page.slug}`;
        set('meta[property="og:url"]', "content", url);
        set('link[rel="canonical"]', "href", url);
    }, [page]);
};

const BlockView: React.FC<{ block: Block }> = ({ block }) => {
    switch (block.kind) {
        case "h":
            return <h2 className="mk-h">{block.text}</h2>;
        case "p":
            return <p className="mk-p">{block.text}</p>;
        case "email":
            return (
                <p className="mk-p">
                    Email:{" "}
                    <a href={`mailto:${block.address}`}>{block.address}</a>
                </p>
            );
        case "ul":
            return (
                <ul className="mk-list">
                    {block.items.map((item) => (
                        <li key={item}>{item}</li>
                    ))}
                </ul>
            );
        case "note":
            return <p className="mk-note">{block.text}</p>;
        case "chat":
            return (
                <div className="lp-proof lp-chat mk-chat">
                    {block.rows.map((row, i) => (
                        <React.Fragment key={i}>
                            <div>
                                <span className="lp-chat-who">{row.who}</span>{" "}
                                <span className="lp-chat-said">{row.said}</span>
                            </div>
                            {(Array.isArray(row.reply) ? row.reply : row.reply ? [row.reply] : []).map(
                                (line) => (
                                    <div className="lp-chat-reply" key={line}>
                                        {line}
                                    </div>
                                ),
                            )}
                        </React.Fragment>
                    ))}
                </div>
            );
        case "table":
            return (
                <div className="mk-tablewrap">
                    <table className="lp-table mk-table">
                        <thead>
                            <tr>
                                {block.head.map((cell) => (
                                    <th key={cell}>{cell}</th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {block.rows.map((row) => (
                                <tr key={row[0]}>
                                    {row.map((cell, i) => (
                                        <td key={i}>{cell}</td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            );
    }
};

const MarketingPage: React.FC<{ page: PublicPage }> = ({ page }) => {
    useSeoHead(page);
    return (
        <div className="lp mk">
            <PublicBar />
            <main className="mk-main">
                <div className="lp-wrap">
                    <div className="mk-head">
                        {!page.legal && (
                            <span className="lp-eyebrow accent">
                                <i className="lp-dot live" />
                                Free to use
                            </span>
                        )}
                        <h1>{page.h1}</h1>
                        {page.intro && <p className="lp-lead">{page.intro}</p>}
                    </div>

                    <article className="mk-body">
                        {(page.blocks ?? []).map((block, i) => (
                            <BlockView block={block} key={i} />
                        ))}
                    </article>
                </div>
            </main>

            {/* The "Get access" call to action that closed every one of these
                pages is gone (2026-08-04) and stays gone after sign-ups opened
                (2026-08-13): the pages say Rustbot is free and describe it, no
                closing pitch. PublicFoot still links them to each other, which
                is navigation rather than persuasion. */}
            <PublicFoot />
        </div>
    );
};

export default MarketingPage;
