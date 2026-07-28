import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import "../landing.css";

// The public front door at "/". Everything else in the app is behind
// ProtectedRoute, so this is the only page a stranger can reach — it has to
// explain the product on its own and hand off to /login.
//
// Two rules shape it:
//   1. It is built from the app's own design tokens (index.css) and shows real
//      interface fragments with real reply strings. The pitch is "here is what
//      you get", so a mocked-up screenshot that doesn't match the product would
//      be the wrong kind of advertising.
//   2. It says invite-only, because that is what the service is right now.
//      No price, no tier grid — there is no billing to point at yet.
//
// Layout lives in landing.css (everything .lp-*, no overlap with App.css).

// Same public server AppFooter links to; same env override.
const DISCORD_COMMUNITY_URL =
    import.meta.env.VITE_DISCORD_COMMUNITY_URL || "https://discord.gg/pFKrcQkKE2";

// The hero's alert ticker. Wording is what the bot actually posts — see
// node-bot's marker feed, PlayerTracker and the upkeep alerts.
type Alert = { kind: string; tone: string; text: string };

const ALERTS: Alert[] = [
    { kind: "HELI", tone: "heli", text: "Patrol Helicopter is in D3." },
    { kind: "SHOP", tone: "shop", text: "New Vending Machine in F5." },
    { kind: "RAID", tone: "raid", text: "Raid Alert: Main base: Wall down" },
    { kind: "TEAM", tone: "team", text: "mira died in K12." },
    { kind: "CARGO", tone: "cargo", text: "Cargo Ship is in R14." },
    { kind: "TRACK", tone: "team", text: "wickedlad joined the server." },
    { kind: "UPKEEP", tone: "heli", text: "LOW UPKEEP comp - 38min left" },
];

const TICKER_MS = 3200;
const TICKER_ROWS = 4;

// Every in-game command, grouped the way the docs page groups them. Showing
// all 38 is the point: the command set IS the product's depth, and a list of
// three examples undersells it.
const COMMAND_GROUPS: { title: string; cmds: string[] }[] = [
    {
        title: "Server & events",
        cmds: ["!pop", "!time", "!wipe", "!heli", "!cargo", "!small", "!large", "!help"],
    },
    {
        title: "Shops",
        cmds: ["!price", "!find", "!compete", "!watch", "!unwatch", "!watchlist"],
    },
    {
        title: "Devices & upkeep",
        cmds: [
            "!add", "!t", "!toggleh", "!devices", "!remove", "!newgroup",
            "!gadd", "!gremove", "!gdelete", "!groups", "!upkeep",
        ],
    },
    {
        title: "Tracking",
        cmds: [
            "!track", "!tracki", "!untrack", "!tracklist", "!online",
            "!tgnew", "!tgadd", "!tgremove", "!tgdelete", "!tgroups",
        ],
    },
    {
        title: "Team & Discord",
        cmds: ["!promote", "!teamtimes", "!discord"],
    },
];

// Marker positions are percentages of the square map box, so the scene scales
// with the viewport instead of sliding off the island.
const TEAM = [
    { name: "jonte", left: "60%", top: "41%" },
    { name: "mira", left: "64.5%", top: "44%" },
    { name: "kez", left: "57%", top: "46.5%" },
    { name: "sil", left: "62%", top: "49%" },
];

const SHOPS = [
    { left: "47%", top: "37%" },
    { left: "55%", top: "57%" },
    { left: "39%", top: "51%" },
    { left: "68%", top: "58%" },
    { left: "34%", top: "43%" },
    { left: "72%", top: "35%" },
];

const Landing: React.FC = () => {
    const { isAuthenticated } = useAuth();
    const [feed, setFeed] = useState<Alert[]>(ALERTS.slice(0, TICKER_ROWS));

    // The ticker is the "it tells you first" claim, demonstrated rather than
    // asserted. Newest on top, oldest falls off the bottom.
    useEffect(() => {
        let next = TICKER_ROWS;
        const timer = setInterval(() => {
            const incoming = ALERTS[next % ALERTS.length];
            next += 1;
            setFeed((rows) => [incoming, ...rows].slice(0, TICKER_ROWS));
        }, TICKER_MS);
        return () => clearInterval(timer);
    }, []);

    return (
        <div className="lp">
            <header className="lp-bar">
                <div className="lp-bar-inner">
                    <a className="lp-brand" href="#top">
                        <div className="brand-mark">R</div>
                        <span className="brand-word">RUSTBOT</span>
                    </a>
                    <div className="hdr-divider" />
                    <nav className="lp-nav">
                        <a href="#features">Features</a>
                        <a href="#commands">Commands</a>
                        <a href="#setup">Setup</a>
                        <a href={DISCORD_COMMUNITY_URL} target="_blank" rel="noopener noreferrer">
                            Discord
                        </a>
                    </nav>
                    <div className="lp-bar-spacer" />
                    <div className="lp-bar-actions">
                        {isAuthenticated ? (
                            <Link className="lp-btn accent sm" to="/dashboard">
                                Open dashboard
                            </Link>
                        ) : (
                            <>
                                <Link className="lp-bar-signin" to="/login">
                                    Log in
                                </Link>
                                <a
                                    className="lp-btn accent sm"
                                    href={DISCORD_COMMUNITY_URL}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                >
                                    Get an invite
                                </a>
                            </>
                        )}
                    </div>
                </div>
            </header>

            <section className="lp-hero" id="top">
                <div className="lp-hero-map" aria-hidden="true">
                    <div className="lp-map-scene">
                        <img src="/hero-map.jpg" alt="" width={1800} height={1800} draggable={false} />
                        <div className="lp-grid" />
                        {SHOPS.map((s, i) => (
                            <div className="lp-mk shop" key={`shop-${i}`} style={{ left: s.left, top: s.top }}>
                                <i />
                            </div>
                        ))}
                        {TEAM.map((t) => (
                            <div className="lp-mk team" key={t.name} style={{ left: t.left, top: t.top }}>
                                <i />
                                <span className="lp-mk-label">{t.name}</span>
                            </div>
                        ))}
                        <div className="lp-mk group" style={{ left: "44%", top: "68%" }}>
                            <i />
                            <span className="lp-mk-label">F5</span>
                        </div>
                        <div className="lp-mk heli">
                            <i />
                            <span className="lp-mk-label">HELI</span>
                        </div>
                        <div className="lp-mk cargo">
                            <i />
                            <span className="lp-mk-label">CARGO</span>
                        </div>
                    </div>
                </div>
                <div className="lp-scrim" />

                <div className="lp-wrap">
                    <div className="lp-hero-body">
                        <span className="lp-eyebrow">
                            <i className="lp-dot live" />
                            Live · 4 teammates · heli in D3
                        </span>
                        <h1>
                            Stop checking
                            <br />
                            your phone.
                        </h1>
                        <p className="lp-lead">
                            Rustbot lives in your team chat and answers the questions you
                            currently alt-tab for — shop prices, heli, cargo, upkeep, who just
                            logged on. The live map runs in a browser tab. Raid alarms reach
                            you either way.
                        </p>
                        <div className="lp-hero-actions">
                            <a
                                className="lp-btn accent"
                                href={DISCORD_COMMUNITY_URL}
                                target="_blank"
                                rel="noopener noreferrer"
                            >
                                Get a beta invite
                            </a>
                            <a className="lp-btn" href="#features">
                                See what it does
                            </a>
                        </div>
                        <div className="lp-legend">
                            <span style={{ color: "var(--accent-hover)" }}>
                                <i className="round" />
                                Your team
                            </span>
                            <span style={{ color: "var(--danger-bright)" }}>
                                <i className="diamond" />
                                Patrol heli
                            </span>
                            <span style={{ color: "var(--warn)" }}>
                                <i />
                                Cargo
                            </span>
                            <span style={{ color: "var(--ok)" }}>
                                <i className="round" />
                                Shops
                            </span>
                        </div>
                    </div>
                </div>

                <aside className="lp-ticker">
                    <div className="lp-ticker-head">
                        <span>Team chat · live</span>
                        <span className="lp-eyebrow">
                            <i className="lp-dot live" />
                        </span>
                    </div>
                    {feed.map((a, i) => (
                        <div className={`lp-ticker-row ${a.tone}`} key={`${a.kind}-${i}-${a.text}`}>
                            <span className="lp-ticker-kind">{a.kind}</span>
                            <span className="lp-ticker-text">{a.text}</span>
                        </div>
                    ))}
                </aside>
            </section>

            <div className="lp-stats">
                <div className="lp-stat">
                    <b>38</b>
                    <span>Chat commands</span>
                </div>
                <div className="lp-stat">
                    <b>1.5s</b>
                    <span>Map refresh</span>
                </div>
                <div className="lp-stat">
                    <b>2-way</b>
                    <span>Discord bridge</span>
                </div>
                <div className="lp-stat">
                    <b>~60s</b>
                    <span>Setup time</span>
                </div>
            </div>

            <section className="lp-section" id="features">
                <div className="lp-wrap">
                    <div className="lp-head">
                        <h2>Everything Rust+ leaves you to do yourself.</h2>
                        <p>
                            The companion app shows you a map. This runs a bot on your server:
                            it answers in team chat, watches the map while nobody is looking,
                            and tells you the moment something changes.
                        </p>
                    </div>

                    <div className="lp-cards">
                        <article className="lp-card wide">
                            <div className="lp-card-body">
                                <div className="lp-card-tag">Chat commands</div>
                                <h3>Ask in team chat, get an answer in team chat</h3>
                                <p>
                                    Shop prices in any currency, the price to beat before you
                                    list something, population, wipe timer, heli and cargo grids,
                                    oil rig calls. No app, no tab, no leaving the raid.
                                </p>
                            </div>
                            <div className="lp-proof lp-chat">
                                <div>
                                    <span className="lp-chat-who">jonte</span>{" "}
                                    <span className="lp-chat-said">!find "sulfur"</span>
                                </div>
                                <div className="lp-chat-reply">Sulfur: 20 Scrap in D7</div>
                                <div>
                                    <span className="lp-chat-who">mira</span>{" "}
                                    <span className="lp-chat-said">!compete mp5</span>
                                </div>
                                <div className="lp-chat-reply">
                                    MP5A4 - 2 shops selling. Cheapest each: 118 scrap (G12), 450
                                    sulfur (G9)
                                </div>
                            </div>
                        </article>

                        <article className="lp-card half">
                            <div className="lp-card-body">
                                <div className="lp-card-tag">Player tracking</div>
                                <h3>Know when they log on</h3>
                                <p>
                                    Track by name or id, pin a whole enemy team to their grid
                                    cell. Joins and leaves land in team chat.
                                </p>
                            </div>
                            <div className="lp-proof">
                                <div className="lp-row">
                                    <span className="lp-status" />
                                    <span style={{ fontWeight: 600 }}>Group F5</span>
                                    <span className="lp-grow" />
                                    <span className="lp-row-meta" style={{ color: "var(--ok)" }}>
                                        4 / 6
                                    </span>
                                </div>
                                <div className="lp-row">
                                    <span className="lp-status" />
                                    <span>wickedlad</span>
                                    <span className="lp-grow" />
                                    <span className="lp-row-meta" style={{ color: "var(--ok)" }}>
                                        online
                                    </span>
                                </div>
                                <div className="lp-row">
                                    <span className="lp-status off" />
                                    <span style={{ color: "var(--text-secondary)" }}>snowballz</span>
                                    <span className="lp-grow" />
                                    <span className="lp-row-meta">6h ago</span>
                                </div>
                            </div>
                        </article>

                        <article className="lp-card third">
                            <div className="lp-card-body">
                                <div className="lp-card-tag">Smart devices</div>
                                <h3>Flip switches from anywhere</h3>
                                <p>
                                    Name a paired switch, then toggle it from chat, Discord or
                                    the browser. Groups converge to one state.
                                </p>
                            </div>
                            <div className="lp-proof">
                                <div className="lp-row on">
                                    <span style={{ fontWeight: 600 }}>lights</span>
                                    <span className="lp-grow" />
                                    <span className="lp-pill on">ON</span>
                                </div>
                                <div className="lp-row">
                                    <span>smelters</span>
                                    <span className="lp-grow" />
                                    <span className="lp-pill">OFF</span>
                                </div>
                                <div className="lp-row on">
                                    <span style={{ fontWeight: 600 }}>turrets</span>
                                    <span className="lp-grow" />
                                    <span className="lp-pill on">ON</span>
                                </div>
                            </div>
                        </article>

                        <article className="lp-card third">
                            <div className="lp-card-body">
                                <div className="lp-card-tag">Upkeep</div>
                                <h3>Never lose a base to decay</h3>
                                <p>
                                    Monitored cupboards report time left and stock, and shout
                                    before they run dry.
                                </p>
                            </div>
                            <div className="lp-proof">
                                <div className="lp-row">
                                    <span>main</span>
                                    <span className="lp-grow" />
                                    <span className="lp-row-meta" style={{ color: "var(--ok)" }}>
                                        41h
                                    </span>
                                </div>
                                <div className="lp-row">
                                    <span>farm</span>
                                    <span className="lp-grow" />
                                    <span className="lp-row-meta" style={{ color: "var(--ok)" }}>
                                        9h
                                    </span>
                                </div>
                                <div className="lp-row warnrow">
                                    <span>comp</span>
                                    <span className="lp-grow" />
                                    <span className="lp-row-meta">LOW 38m</span>
                                </div>
                            </div>
                        </article>

                        <article className="lp-card third">
                            <div className="lp-card-body">
                                <div className="lp-card-tag">Discord</div>
                                <h3>Same bot, second screen</h3>
                                <p>
                                    Bind a channel and team chat mirrors both ways. Every command
                                    works from Discord, the common ones as slash commands.
                                </p>
                            </div>
                            <div className="lp-proof lp-chat">
                                <div>
                                    <span className="lp-chat-who">#rust-team</span>{" "}
                                    <span className="lp-chat-said">/pop</span>
                                </div>
                                <div className="lp-chat-reply">Currently 187 out of 250 playing.</div>
                                <div>
                                    <span className="lp-chat-who">kez</span>{" "}
                                    <span className="lp-chat-said">on my way, 2 min</span>
                                </div>
                                <div className="lp-chat-reply">→ relayed into team chat</div>
                            </div>
                        </article>
                    </div>
                </div>
            </section>

            <section className="lp-section alt" id="commands">
                <div className="lp-wrap">
                    <div className="lp-head">
                        <h2>38 commands. No cheat sheet needed.</h2>
                        <p>
                            Everything is a <code style={{ fontFamily: "var(--font-mono)" }}>!word</code>{" "}
                            in team chat, and <code style={{ fontFamily: "var(--font-mono)" }}>!help</code>{" "}
                            lists the lot. Multi-word names go in quotes.
                        </p>
                    </div>
                    <div className="lp-cmds">
                        {COMMAND_GROUPS.map((g) => (
                            <div className="lp-cmdgroup" key={g.title}>
                                <h3>{g.title}</h3>
                                <div className="lp-cmdlist">
                                    {g.cmds.map((c) => (
                                        <code key={c}>{c}</code>
                                    ))}
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            </section>

            <section className="lp-section">
                <div className="lp-wrap">
                    <div className="lp-head">
                        <h2>Every server you've paired, in one list.</h2>
                        <p>
                            Flip a bot on or off, open its live map, read the chat log. Whether
                            the service itself is up is in the top bar, on every page.
                        </p>
                    </div>
                    <div className="lp-shot">
                        <div className="lp-shot-head">
                            <h3>My bots</h3>
                            <span>3 servers · 1 running</span>
                        </div>
                        <table className="lp-table">
                            <thead>
                                <tr>
                                    <th>Server</th>
                                    <th style={{ width: 130 }}>Status</th>
                                    <th style={{ width: 90 }}>Power</th>
                                    <th style={{ width: 80 }} />
                                </tr>
                            </thead>
                            <tbody>
                                <tr className="running">
                                    <td className="lp-server">EU Main 5x</td>
                                    <td>
                                        <span className="lp-runstate ok">
                                            <i className="lp-status" />
                                            Running
                                        </span>
                                    </td>
                                    <td>
                                        <span className="lp-toggle on">
                                            <i />
                                        </span>
                                    </td>
                                    <td>
                                        <span className="lp-pill">MAP</span>
                                    </td>
                                </tr>
                                <tr>
                                    <td className="lp-server">Rustoria EU Main</td>
                                    <td>
                                        <span className="lp-runstate">
                                            <i className="lp-status off" />
                                            Stopped
                                        </span>
                                    </td>
                                    <td>
                                        <span className="lp-toggle">
                                            <i />
                                        </span>
                                    </td>
                                    <td>
                                        <span className="lp-pill">MAP</span>
                                    </td>
                                </tr>
                                <tr>
                                    <td className="lp-server">Solo Duo Trio EU</td>
                                    <td>
                                        <span className="lp-runstate">
                                            <i className="lp-status off" />
                                            Stopped
                                        </span>
                                    </td>
                                    <td>
                                        <span className="lp-toggle">
                                            <i />
                                        </span>
                                    </td>
                                    <td>
                                        <span className="lp-pill">MAP</span>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
            </section>

            <section className="lp-section alt" id="setup">
                <div className="lp-wrap">
                    <div className="lp-head">
                        <h2>Running in about a minute.</h2>
                        <p>
                            One bot per team, one Rust+ pairing. Nothing to install on the game
                            server and nothing to configure afterwards.
                        </p>
                    </div>
                    <div className="lp-steps">
                        <div className="lp-step">
                            <b>01</b>
                            <h3>Link Rust+</h3>
                            <p>
                                Sign in through Steam, then run “Link with Rust+” once from the
                                dashboard. A small browser extension hands over the token
                                Facepunch only gives the mobile app.
                            </p>
                        </div>
                        <div className="lp-step">
                            <b>02</b>
                            <h3>Pair your server</h3>
                            <p>
                                In game: <code>ESC → Rust+ → Pair</code>. The server appears on
                                your dashboard. Flip it on.
                            </p>
                        </div>
                        <div className="lp-step">
                            <b>03</b>
                            <h3>Say hi</h3>
                            <p>
                                Type <code>!help</code> in team chat. Switches, alarms and
                                storage monitors join by pairing them from their in-game panel.
                            </p>
                        </div>
                    </div>
                </div>
            </section>

            <section className="lp-cta">
                <div className="lp-wrap lp-cta-inner">
                    <span className="lp-eyebrow accent">Closed beta</span>
                    <h2>Free while it's in beta.</h2>
                    <p>
                        Rustbot is invite-only right now — small waves, so that problems reach a
                        human instead of a hundred people at once. Ask in the Discord and you
                        get a code; every feature is switched on from the first login, on as
                        many servers as you pair.
                    </p>
                    <div className="lp-cta-actions">
                        <a
                            className="lp-btn accent"
                            href={DISCORD_COMMUNITY_URL}
                            target="_blank"
                            rel="noopener noreferrer"
                        >
                            Ask for an invite
                        </a>
                        <Link className="lp-btn" to="/login">
                            I have a code
                        </Link>
                    </div>
                    <div className="lp-cta-meta">
                        <span>Unlimited servers</span>
                        <i>·</i>
                        <span>Discord bridge</span>
                        <i>·</i>
                        <span>Player tracking</span>
                        <i>·</i>
                        <span>No card, no tiers</span>
                    </div>
                </div>
            </section>

            <div className="lp-wrap">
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
                        <Link to="/login">Log in</Link>
                    </nav>
                </footer>
            </div>
        </div>
    );
};

export default Landing;
