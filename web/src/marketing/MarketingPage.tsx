import React, { useEffect } from "react";
import { Link } from "react-router-dom";
import { PublicBar, PublicFoot } from "./PublicChrome";
import { DISCORD_COMMUNITY_URL } from "../links";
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
                        <span className="lp-eyebrow accent">
                            <i className="lp-dot live" />
                            Free during beta
                        </span>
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

            <section className="lp-cta">
                <div className="lp-wrap lp-cta-inner">
                    <h2>Get access</h2>
                    <p>
                        Rustbot is free during beta. Join the community Discord and ask for
                        access, and you will be approved.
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

export default MarketingPage;
