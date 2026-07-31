import React from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import DiscordMark from "../components/DiscordMark";
import HeroMap from "./landing/HeroMap";
import LiveDemos from "./landing/LiveDemos";
import { DISCORD_COMMUNITY_URL } from "../links";
import "../landing.css";

// The public front door at "/". Everything else in the app is behind
// ProtectedRoute, so this is the only page a stranger can reach, and it has to
// explain the product on its own and hand off to /login.
//
// Three rules shape it:
//   1. It is built from the app's own design tokens (index.css) and shows real
//      interface fragments with real reply strings. The pitch is "here is what
//      you get", so a mocked-up screenshot that doesn't match the product would
//      be the wrong kind of advertising. The hero map takes that furthest: it
//      is the dashboard's own map view over a frozen snapshot (see
//      landing/HeroMap.tsx), not a picture of one.
//   2. It says invite-only, because that is what the service is right now.
//      No price, no tier grid, since there is no billing to point at yet.
//   3. No em dashes in anything a visitor reads. They are the house style in
//      comments, and they read as machine-written in marketing copy.
//
// Layout lives in landing.css (everything .lp-*, no overlap with App.css).

const Landing: React.FC = () => {
    const { isAuthenticated } = useAuth();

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
                        <a href="#live">Dashboard preview</a>
                        <a href="#features">Features</a>
                        <a href="#setup">Setup</a>
                        <a
                            className="discord"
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
                    <HeroMap />
                </div>
                <div className="lp-scrim" />

                <div className="lp-wrap">
                    <div className="lp-hero-body">
                        <h1>
                            Your whole server
                            <br />
                            in one dashboard.
                        </h1>
                        <p className="lp-lead">
                            See teammates, events and vending machines on a live map. Flip
                            switches individually or as groups straight from the browser. Track
                            players and see when they were last online.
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
                            <a className="lp-btn" href="#live">
                                Preview the dashboard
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
                            <span style={{ color: "#ece7dd" }}>
                                <i className="pentagon" />
                                Rocks
                            </span>
                        </div>
                    </div>
                </div>
            </section>

            <section className="lp-section" id="live">
                <div className="lp-wrap">
                    <div className="lp-head">
                        <h2>Dashboard Preview</h2>
                        <p>
                            The actual dashboard panels, filled with demo data. Try the controls
                            yourself.
                        </p>
                    </div>
                    <LiveDemos />
                </div>
            </section>

            <section className="lp-section alt" id="features">
                <div className="lp-wrap">
                    <div className="lp-head">
                        <h2>The extras live in team chat.</h2>
                        <p>
                            Rustbot is your Rust+ app with extras. It sits in your team chat and
                            answers commands there, so the things the game makes you go and look
                            up arrive while you are still holding the gun. Around 40 of them.
                            Here are a few.
                        </p>
                    </div>

                    <div className="lp-cards">
                        <article className="lp-card wide">
                            <div className="lp-card-body">
                                <div className="lp-card-tag">Shop search</div>
                                <h3>Find who is selling it, without the walk</h3>
                                <p>
                                    Every vending machine on the map, searched from chat. Ask
                                    what a thing costs and where, or name the currency you want
                                    to pay in.
                                </p>
                            </div>
                            <div className="lp-proof lp-chat">
                                <div>
                                    <span className="lp-chat-who">jonte</span>{" "}
                                    <span className="lp-chat-said">!find "rocket"</span>
                                </div>
                                {/* One reply line per option, up to five: that is what
                                    findItem sends, and the currencies differ per shop. */}
                                <div className="lp-chat-reply">Rocket: 380 Scrap in Y11</div>
                                <div className="lp-chat-reply">Rocket: 1200 Sulfur in S11</div>
                                <div>
                                    <span className="lp-chat-who">kez</span>{" "}
                                    <span className="lp-chat-said">!price scrap "garage door"</span>
                                </div>
                                <div className="lp-chat-reply">
                                    Garage Door: 75 Scrap in O15
                                </div>
                            </div>
                        </article>

                        <article className="lp-card half">
                            <div className="lp-card-body">
                                <div className="lp-card-tag">Server</div>
                                <h3>Pop, clock and wipe</h3>
                                <p>
                                    How long until dark in real minutes, not in-game hours. Who
                                    is on. How long this map has left.
                                </p>
                            </div>
                            <div className="lp-proof lp-chat">
                                <div>
                                    <span className="lp-chat-who">sil</span>{" "}
                                    <span className="lp-chat-said">!pop</span>
                                </div>
                                <div className="lp-chat-reply">
                                    Currently 187 out of 250 playing.
                                </div>
                                <div>
                                    <span className="lp-chat-who">jonte</span>{" "}
                                    <span className="lp-chat-said">!time</span>
                                </div>
                                <div className="lp-chat-reply">
                                    The current Time is: 19:24 - 21min till sunset (20:12)
                                </div>
                                <div>
                                    <span className="lp-chat-who">kez</span>{" "}
                                    <span className="lp-chat-said">!wipe</span>
                                </div>
                                <div className="lp-chat-reply">
                                    Last wipe 29d 4h ago | next in 1d 20h
                                </div>
                            </div>
                        </article>

                        <article className="lp-card third">
                            <div className="lp-card-body">
                                <div className="lp-card-tag">Watchlist</div>
                                <h3>Tell me when it shows up</h3>
                                <p>
                                    Put an item on watch and the bot shouts the moment a shop
                                    lists it.
                                </p>
                            </div>
                            <div className="lp-proof lp-chat">
                                <div>
                                    <span className="lp-chat-who">sil</span>{" "}
                                    <span className="lp-chat-said">!watch "rocket"</span>
                                </div>
                                <div className="lp-chat-reply">
                                    Watching "rocket" - will alert on new listings.
                                </div>
                            </div>
                        </article>

                        <article className="lp-card third">
                            <div className="lp-card-body">
                                <div className="lp-card-tag">Selling</div>
                                <h3>The price to beat</h3>
                                <p>
                                    Before you list something, ask what the rest of the map is
                                    charging for it.
                                </p>
                            </div>
                            <div className="lp-proof lp-chat">
                                <div>
                                    <span className="lp-chat-who">mira</span>{" "}
                                    <span className="lp-chat-said">!compete mp5</span>
                                </div>
                                <div className="lp-chat-reply">
                                    MP5A4 - 2 shops selling. Cheapest each: 118 scrap (S11), 450
                                    sulfur (AA9)
                                </div>
                            </div>
                        </article>

                        <article className="lp-card third">
                            <div className="lp-card-body">
                                <div className="lp-card-tag">Translate</div>
                                <h3>Say it in their language</h3>
                                <p>
                                    Answer the teammate who does not share one with you, without
                                    leaving the game.
                                </p>
                            </div>
                            <div className="lp-proof lp-chat">
                                <div>
                                    <span className="lp-chat-who">mira</span>{" "}
                                    <span className="lp-chat-said">!translate es hey guys</span>
                                </div>
                                <div className="lp-chat-reply">[es] hola chicos</div>
                            </div>
                        </article>
                    </div>
                </div>
            </section>

            <section className="lp-section" id="bots">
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
                            <span>3 servers · 1 of 4 running</span>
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
                                    <td className="lp-server">Rustafied.com - EU Long III</td>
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
                                dashboard.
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
                            <h3>Try it out</h3>
                            <p>
                                Type <code>!help</code> in team chat for a list of all commands.
                                Start adding switches, alarms and storage monitors by pairing
                                them in-game.
                            </p>
                        </div>
                    </div>
                </div>
            </section>

            <section className="lp-cta">
                <div className="lp-wrap lp-cta-inner">
                    <span className="lp-eyebrow accent">Closed beta</span>
                    <h2>Get started</h2>
                    <p>
                        Rustbot is invite-only right now. Join the community Discord to request
                        an invitation link.
                    </p>
                    <div className="lp-cta-actions">
                        <a
                            className="lp-btn accent"
                            href={DISCORD_COMMUNITY_URL}
                            target="_blank"
                            rel="noopener noreferrer"
                        >
                            Get your beta link
                        </a>
                        <Link className="lp-btn" to="/login">
                            I have a code
                        </Link>
                    </div>
                    <div className="lp-cta-meta">
                        <span>4 concurrent bots</span>
                        <i>·</i>
                        <span>Discord bot</span>
                        <i>·</i>
                        <span>Player tracking</span>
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
