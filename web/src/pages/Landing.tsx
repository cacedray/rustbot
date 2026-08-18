import React from "react";
import HeroMap from "./landing/HeroMap";
import LiveDemos from "./landing/LiveDemos";
import { PublicBar, PublicFoot } from "../marketing/PublicChrome";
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
//   2. It says free to use, and no more than that (2026-08-13, sign-ups open).
//      No price grid, no CTA blocks: the page states it and moves on.
//   3. No em dashes in anything a visitor reads. They are the house style in
//      comments, and they read as machine-written in marketing copy.
//
// Layout lives in landing.css (everything .lp-*, no overlap with App.css).

const Landing: React.FC = () => {
    // The bar and footer are shared with the marketing pages (PublicChrome), so
    // the signed-in/signed-out logic that used to live here lives there now.
    return (
        <div className="lp">
            <PublicBar sectionLinks />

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
                            See where your teammates are on a live map of the real server.
                            Flip switches individually or as groups straight from the
                            browser. Track players and see when they were last online.
                        </p>
                        {/* The site owner's own words. The em dash that used to sit
                            after "beta" is gone (2026-08-03): the waiver for strings
                            they wrote themselves is withdrawn, the words are not
                            touched. It is also the acceptance test for the whole
                            prerender: "no Node.js" has to appear in the RAW response
                            of "/", which it cannot in a client-rendered SPA. */}
                        <p className="lp-lead lp-claim">
                            Rustbot is hosted and free. No Node.js, no VPS, no
                            self-hosting.
                        </p>
                        {/* The invite CTA that used to sit here is gone (2026-08-04)
                            and was not brought back when sign-ups opened (2026-08-13):
                            the claim line above says free, the bar has Log in, and
                            that is the whole funnel by choice. */}
                        <div className="lp-hero-actions">
                            <a className="lp-btn" href="#live">
                                Preview the dashboard
                            </a>
                        </div>
                        <div className="lp-legend">
                            <span style={{ color: "var(--accent-hover)" }}>
                                <i className="round" />
                                Your team
                            </span>
                            <span style={{ color: "var(--warn)" }}>
                                <i />
                                Tracked group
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
                            up arrive while you are still holding the gun. Around 30 of them.
                            Here are a few.
                        </p>
                    </div>

                    <div className="lp-cards">
                        {/* The Shop search card stood here, and the Watchlist and
                            Selling cards below, until 2026-08-04. All three read
                            vending-machine map markers, which Rust+ stopped
                            sending. Replaced with things the bot still does; the
                            old copy is in git at the commit that removed it. */}
                        <article className="lp-card wide">
                            <div className="lp-card-body">
                                <div className="lp-card-tag">Upkeep</div>
                                <h3>Find out before the base decays, not after</h3>
                                <p>
                                    Put a storage monitor on each tool cupboard and the bot
                                    watches all of them. One warning under an hour, one more
                                    when it runs dry, and nothing in between.
                                </p>
                            </div>
                            <div className="lp-proof lp-chat">
                                <div>
                                    <span className="lp-chat-who">jonte</span>{" "}
                                    <span className="lp-chat-said">!upkeep</span>
                                </div>
                                {/* upkeepInfo's overview format (upkeepHoursCompact),
                                    then the alert applyUpkeepAlerts actually sends:
                                    "LOW UPKEEP <name> - " + upkeepMessage(). */}
                                <div className="lp-chat-reply">
                                    main - 41hr00min, farm - 9hr00min, comp - 38min
                                </div>
                                <div className="lp-chat-reply">
                                    LOW UPKEEP comp - Upkeep: 38m left | Wood 12000, Stones 4000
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
                                <div className="lp-card-tag">Tracking</div>
                                <h3>Know when they log on</h3>
                                <p>
                                    Name the neighbours once and the whole team hears it the
                                    moment they come back. Tracked by player, so a rename does
                                    not shake it off.
                                </p>
                            </div>
                            <div className="lp-proof lp-chat">
                                <div>
                                    <span className="lp-chat-who">sil</span>{" "}
                                    <span className="lp-chat-said">!track wickedlad</span>
                                </div>
                                <div className="lp-chat-reply">
                                    Now tracking wickedlad (1420331), currently online.
                                </div>
                                <div className="lp-chat-reply">wickedlad joined the server.</div>
                            </div>
                        </article>

                        <article className="lp-card third">
                            <div className="lp-card-body">
                                <div className="lp-card-tag">Switches</div>
                                <h3>Flip the base from chat</h3>
                                <p>
                                    Name a smart switch once, then flip it by name. Put several
                                    in a group and one command sets all of them the same way.
                                </p>
                            </div>
                            <div className="lp-proof lp-chat">
                                <div>
                                    <span className="lp-chat-who">mira</span>{" "}
                                    <span className="lp-chat-said">!t lights</span>
                                </div>
                                <div className="lp-chat-reply">lights is now turned on</div>
                                <div>
                                    <span className="lp-chat-who">kez</span>{" "}
                                    <span className="lp-chat-said">!t base</span>
                                </div>
                                <div className="lp-chat-reply">
                                    Group "base" is now OFF - 4 set.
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

                        <article className="lp-card half">
                            <div className="lp-card-body">
                                <div className="lp-card-tag">Trust</div>
                                <h3>Teammates you trust, not everyone in chat</h3>
                                <p>
                                    Tracking and switches need the owner's trust. Add someone
                                    with !trust or !admin, or as a friend on the dashboard.
                                    Anyone else still gets pop, time, wipe and help.
                                </p>
                            </div>
                            <div className="lp-proof lp-chat">
                                <div>
                                    <span className="lp-chat-who">rando</span>{" "}
                                    <span className="lp-chat-said">!t lights</span>
                                </div>
                                <div className="lp-chat-reply">
                                    That command needs trust. Ask the owner or an admin.
                                </div>
                                <div>
                                    <span className="lp-chat-who">nils</span>{" "}
                                    <span className="lp-chat-said">!trust rando</span>
                                </div>
                                <div className="lp-chat-reply">
                                    Trusted rando. They can use bot commands on every server you
                                    run.
                                </div>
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

            {/* Nothing between the setup steps and the footer. There was a
                pricing section here, then briefly an "Invite only." section that
                replaced it. Both are gone and stay gone with sign-ups open: the
                page describes what the bot does and ends. The hero's claim line
                already says it is free; repeating it here would be a pitch. */}
            <PublicFoot />
        </div>
    );
};

export default Landing;
