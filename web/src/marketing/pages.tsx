// Every public page in one file: its URL, its head tags, and its content.
//
// This list is the single source of truth for four things that must never
// disagree — the router's public routes, the footer's link map, sitemap.xml,
// and the <title>/<meta> the prerenderer bakes into each HTML file. A page
// added here appears in all four without another edit.
//
// House rules for the copy below:
//   * Every claim is checked against the code. Command names come from
//     RustCommandHandler's table, reply lines from what the bot actually sends.
//     Nothing here is invented to sound good: no user counts, no uptime figures,
//     no testimonials, no comparisons to other people's software.
//   * No em dashes in anything a visitor reads (house rule). There is no longer
//     an exception: the three owner-specified strings that used to carry one
//     were repunctuated 2026-08-03, words unchanged.

export type Block =
    | { kind: "p"; text: string }
    | { kind: "h"; text: string }
    | { kind: "ul"; items: string[] }
    /** In-game exchange: what someone types and what the bot answers. */
    | { kind: "chat"; rows: { who: string; said: string; reply?: string | string[] }[] }
    | { kind: "table"; head: string[]; rows: string[][] }
    | { kind: "note"; text: string };

export type PublicPage = {
    /** URL path without the leading slash. "" is the landing page. */
    slug: string;
    /** Footer link text. */
    navLabel: string;
    /** <title>. Unique per page. */
    title: string;
    /** <meta name="description">. Unique per page, and the og:description too. */
    description: string;
    /** How the page is rendered: block content, the shared docs body, or the
     *  landing page component. */
    kind: "blocks" | "docs" | "landing";
    /** Legal pages (privacy, impressum): linked in the footer but not the SEO page map. */
    legal?: boolean;
    /** Visible <h1>. */
    h1?: string;
    /** Standfirst under the h1. */
    intro?: string;
    blocks?: Block[];
};

// This used to be called CTA_NOTE, and it was one: "Join the Discord and ask
// for access, and you will be approved." Rewritten 2026-08-04 to "invite only",
// and again 2026-08-13 when sign-ups opened and the invite gate was deleted.
// It still states the position instead of soliciting: one plain sentence, no
// pitch, no urgency. That restraint is deliberate (the owner's call), so keep
// it a statement even though anyone may now sign up.
const ACCESS_NOTE = "Rustbot is free to use. Signing up is a Steam sign-in and a username.";

export const PUBLIC_PAGES: PublicPage[] = [
    {
        slug: "",
        navLabel: "Home",
        // These two are the link unfurl. They are what Discord prints as the
        // headline and the blurb when somebody pastes rustbot.ccdray.com into a
        // channel, so they get read far more often than the page itself, by
        // people deciding in two seconds whether this is worth a click. Rewritten
        // by the site owner 2026-08-03: the old pair opened on an em dash, which
        // is the single loudest "written by a machine" tell there is, and no
        // amount of accurate copy after it buys the credibility back.
        //
        // Rewritten again 2026-08-04. The old pair sold the thing ("free while it
        // is in beta", "Join the Discord for an invite code") and the invitation
        // at the end was the part that had to go: an unfurl is exactly where a
        // stranger meets this, so a solicitation there reaches the widest and
        // least intended audience of any string in the product.
        title: "Rustbot: a hosted Rust+ and Discord bot",
        description:
            "A hosted Rust+ bot with a live dashboard, around 30 commands in team chat, and a Discord bridge. Free to use.",
        kind: "landing",
    },

    {
        // Was the "Free access" / pricing page, and it was the most sales-shaped
        // page on the site: what it costs, how to get in, and a queue that "moves".
        // Rewritten 2026-08-04 into a plain statement of how access works, because
        // there is nothing on offer. The slug is kept rather than changed: the URL
        // is already linked and indexed, and a rename would trade a truthful page
        // for a 404.
        slug: "free-rust-plus-discord-bot",
        navLabel: "Access",
        title: "Access and hosting | Rustbot",
        description:
            "Rustbot is a hosted Rust+ Discord bot: no Node.js, no VPS and no self-hosting. It is free to use.",
        h1: "How access and hosting work",
        intro: "Who it runs for, and what hosted means.",
        kind: "blocks",
        blocks: [
            {
                kind: "p",
                text:
                    "Rustbot is hosted: it runs on our servers, not yours. There is nothing to self-host, which means no Node.js, no VPS, no Docker and no process of yours to keep alive. An account holder signs in with Steam, pairs a server from inside the game, and the bot is in their team chat.",
            },
            { kind: "h", text: "Who it runs for" },
            {
                kind: "p",
                text:
                    "Rustbot is free to use. Sign in with Steam, pick a username, and pair a server from inside the game. There is no invite code and no waiting list.",
            },
            {
                kind: "p",
                text:
                    "It is a small service by design. Everything the bot does egresses a single connection, and a busy game server offers it a limited number of slots, so it is built to serve a modest number of teams well rather than everyone at once.",
            },
            { kind: "h", text: "What an account covers" },
            {
                kind: "ul",
                items: [
                    "Around 30 in-game commands in team chat, from upkeep to smart switches.",
                    "Four bots running at the same time on one account. Pair as many servers as you like and choose which are on.",
                    "The live dashboard: map, teammates, tracked players, switches, chat.",
                    "The Discord bridge: team chat mirrored into a channel, commands usable from there.",
                    "Raid alarms through the Rust+ companion push, and upkeep warnings in chat.",
                ],
            },
            { kind: "note", text: ACCESS_NOTE },
        ],
    },

    {
        slug: "hosted-rust-plus-bot",
        navLabel: "Why Rustbot",
        title: "Hosted Rust+ bot: nothing to run, nothing to update | Rustbot",
        description:
            "A hosted Rust+ bot built fresh: one bot for the whole team, alerts in team chat, a live map in the browser. Nothing to install, nothing to keep alive.",
        h1: "A hosted Rust+ bot, built fresh",
        intro: "Why it works the way it does, and what you get for it.",
        kind: "blocks",
        blocks: [
            {
                kind: "p",
                text:
                    "Rustbot is new. It was written from scratch against the Rust+ companion protocol, and the decisions below are the reason it behaves the way it does. It is hosted, so the whole category of work that usually comes with a game bot, the setup and the updates and the box it lives on, is not yours.",
            },
            { kind: "h", text: "Nothing to run" },
            {
                kind: "p",
                text:
                    "The usual shape of a Rust+ bot is a repository you clone, a runtime you install, a token file you edit and a machine you keep online. Rustbot has none of those steps because it is already running. Sign in with Steam, pair the server in game, done. When the game updates and the protocol shifts, that is our problem, not an afternoon of yours.",
            },
            { kind: "h", text: "One bot for the whole team" },
            {
                kind: "p",
                text:
                    "One person pairs the server and everybody in the team gets it. The announcements land in team chat where you are all already reading, and no teammate has to set anything up or run a copy of their own. Pair a server a teammate already covers and the bot stays off rather than doubling every message.",
            },
            { kind: "h", text: "The dashboard is a browser tab" },
            {
                kind: "p",
                text:
                    "The live map, the switch panel, the tracked player list and the chat log are a web page, not another app to install. Open it on a second monitor or a phone browser while you play.",
            },
            { kind: "h", text: "What you actually get" },
            {
                kind: "table",
                head: ["Thing", "What it does"],
                rows: [
                    ["Upkeep alerts", "A warning before a tool cupboard runs dry, and again when it has."],
                    ["Player tracking", "Join and leave notices for players you name, plus when they were last seen."],
                    ["Raid alarms", "A Smart Alarm going off reaches team chat and Discord, with the title you gave it."],
                    ["Smart devices", "Switches flipped from chat or from the dashboard, one at a time or as a group."],
                    ["Live map", "Teammates on the real server map with their grid positions, in a browser tab."],
                    ["Team notices", "Deaths with the grid, and teammates going online or offline."],
                    ["Discord bridge", "Team chat mirrored into a channel, and commands usable from there."],
                ],
            },
            { kind: "note", text: ACCESS_NOTE },
        ],
    },

    // TWO PAGES WERE REMOVED FROM HERE on 2026-08-04: "rust-shop-prices"
    // (/rust-shop-prices) and "rust-heli-cargo-timers" (/rust-heli-cargo-timers).
    //
    // Both were built entirely on Rust+ map markers, and a Rust update stopped
    // Rust+ sending them (rust_reboot/main #159958, measured empty against a live
    // server on 2026-08-04). Every claim on both pages had become false: shop
    // search, price comparison, the watchlist, heli and cargo grids, oil rig
    // calls, new-vending announcements. This list drives the router, the footer,
    // sitemap.xml and the prerenderer, so removing the entries takes both URLs
    // off the site in one edit. Their copy is in git, at the commit that removed
    // them, if the markers ever come back.

    {
        slug: "rust-upkeep-alerts",
        navLabel: "Upkeep alerts",
        title: "Rust upkeep alerts before your base decays | Rustbot",
        description:
            "Rustbot watches your tool cupboards through a storage monitor and warns in team chat before upkeep runs out, then again when the base starts decaying.",
        h1: "Upkeep alerts before the decay starts",
        intro: "Your tool cupboards, watched, so a wipe does not end in a surprise.",
        kind: "blocks",
        blocks: [
            {
                kind: "p",
                text:
                    "Pair a storage monitor to each of your tool cupboards and you get one overview of all of them: how long every base has left, in one line. The outpost farm and the far compound are the ones that decay, because they are the ones you forget, and this is what stops that happening.",
            },
            { kind: "h", text: "Two warnings, not a stream of them" },
            {
                kind: "ul",
                items: [
                    "One warning when a cupboard drops under an hour of upkeep left.",
                    "One more when it has run out and the building is decaying.",
                ],
            },
            {
                kind: "p",
                text:
                    "Two lines per cupboard, per emptying, and nothing in between. An alert you get used to ignoring is not an alert. Refill the cupboard and the warning re-arms itself for next time.",
            },
            { kind: "h", text: "Ask instead of waiting" },
            {
                kind: "chat",
                rows: [
                    {
                        who: "sil",
                        said: "!upkeep",
                        reply: "main 41h · farm 9h · comp LOW 38m",
                    },
                ],
            },
            {
                kind: "p",
                text:
                    "!upkeep is a one line overview of every cupboard you have monitored. !upkeep followed by a name gives that one in full: exact time remaining and what is in it.",
            },
            {
                kind: "p",
                text:
                    "Stock lists only the four things that actually pay upkeep, wood, stone, metal fragments and high quality metal, in build order. Tools you happen to be storing in the cupboard are not enumerated at you.",
            },
            { kind: "note", text: ACCESS_NOTE },
        ],
    },

    {
        slug: "rust-player-tracking",
        navLabel: "Player tracking",
        title: "Rust player tracking: join and leave alerts | Rustbot",
        description:
            "Track named players on your Rust server and get a team chat notice when they join or leave, plus when each was last seen online. Grouped by base if you want.",
        h1: "Know when they log on",
        intro: "Join and leave notices for the players you care about.",
        kind: "blocks",
        blocks: [
            {
                kind: "p",
                text:
                    "The neighbours logging in is the most useful thing you can know in Rust, and the game will not tell you. Name a player once and Rustbot announces their arrivals and departures in team chat for the rest of the wipe.",
            },
            { kind: "h", text: "Track by name, keep tracking after a rename" },
            {
                kind: "chat",
                rows: [
                    {
                        who: "benzo",
                        said: '!track "wickedlad"',
                        reply: "Now tracking wickedlad (currently online).",
                    },
                    { who: "Rustbot", said: "wickedlad joined the server." },
                ],
            },
            {
                kind: "p",
                text:
                    "Tracking binds to the player, not to the text you typed, so somebody changing their display name does not shake you off. The name you used is kept as a label and the announcement shows both.",
            },
            { kind: "h", text: "Ask who is on" },
            {
                kind: "chat",
                rows: [
                    {
                        who: "dex",
                        said: "!online",
                        reply: "4 of 6 tracked online: benzo, dex, kruger, wickedlad.",
                    },
                ],
            },
            {
                kind: "p",
                text:
                    "!tracklist shows everyone you follow, !untrack drops one, and an offline player carries how long ago they were last seen.",
            },
            { kind: "h", text: "Group them by base" },
            {
                kind: "p",
                text:
                    "Put a group on the map where a base is, add the players who live there, and the dashboard shows that group with who is currently on. Groups can be placed from chat at your own position or by naming a grid cell, and they show up on the live map.",
            },
            {
                kind: "note",
                text:
                    "Tracking depends on the server publishing its player list. Servers that hide it, which includes Facepunch official servers, cannot be tracked by anyone. " +
                    ACCESS_NOTE,
            },
        ],
    },

    {
        slug: "rust-live-map",
        navLabel: "Live map",
        title: "Live Rust map in your browser | Rustbot",
        description:
            "A live map of your Rust server in a browser tab: teammates, monuments, ore and well overlays, next to your switches, chat and tracked players.",
        h1: "Your server, live, in a browser tab",
        intro: "The map the game does not give you, on a second screen.",
        kind: "blocks",
        blocks: [
            {
                kind: "p",
                text:
                    "The dashboard draws your actual server map, the real one for this wipe, and puts the moving parts on it. Open it on a second monitor or a phone while you play. There is nothing to install.",
            },
            { kind: "h", text: "On the map" },
            {
                kind: "ul",
                items: [
                    "Your teammates, live, with who is offline and for how long.",
                    "Monuments, labelled, and the grid under everything.",
                    "A link straight to this wipe's page on RustMaps, for ore and loot.",
                    "Tracked players and your map groups, with who is online right now.",
                ],
            },
            { kind: "h", text: "Next to the map" },
            {
                kind: "ul",
                items: [
                    "Smart switches and switch groups, flipped from the page.",
                    "Tool cupboard upkeep, with what is left in each.",
                    "Team chat, readable and writable from the browser.",
                    "The team roster, with the grid each teammate is standing in.",
                ],
            },
            { kind: "h", text: "Open it with your team" },
            {
                kind: "p",
                text:
                    "Share a server with a teammate's account and they get the same page: the same map, the same switches, the same chat. Everyone can have it open at once.",
            },
            { kind: "note", text: ACCESS_NOTE },
        ],
    },

    {
        slug: "rust-plus-bot-commands",
        navLabel: "Commands",
        title: "Rust+ bot commands: the full list | Rustbot",
        description:
            "Every Rustbot command for Rust team chat and Discord: upkeep, player tracking, smart switches, device and track groups, team tools, translation.",
        kind: "docs",
    },

    {
        slug: "privacy",
        navLabel: "Privacy",
        title: "Privacy policy | Rustbot",
        description:
            "What Rustbot collects, where it is stored, how long it is kept, and how to delete your account.",
        h1: "Privacy policy",
        intro: "Last updated August 2026.",
        kind: "blocks",
        legal: true,
        blocks: [
            {
                kind: "p",
                text:
                    "Rustbot is a hosted Rust+ companion service at rustbot.ccdray.com. This page describes what personal data the service processes, why, and what choices you have. If anything here is unclear, contact us through the Discord support server linked in the site footer.",
            },
            { kind: "h", text: "Who is responsible" },
            {
                kind: "p",
                text:
                    "The operator of Rustbot is responsible for processing under applicable data-protection law. Contact details are on the Impressum page.",
            },
            { kind: "h", text: "What we collect" },
            {
                kind: "ul",
                items: [
                    "Steam account data when you sign in: SteamID64 and display name from Steam OpenID.",
                    "The username you choose on Rustbot.",
                    "Rust+ pairing credentials and bot configuration (server address, player token, device names, tracked players, Discord channel bindings).",
                    "Team chat messages mirrored into the dashboard command log and, when bound, into Discord.",
                    "Optional Rust+ companion (FCM) credentials if you link through User Settings, used for server pairing and smart-alarm pushes.",
                    "Optional Discord account linkage if you use the dashboard pairing flow.",
                    "Anonymous page-view analytics when enabled on the server: route, click labels, referrer, session id, and your IP as seen by the server (signed-in users are also tagged with their username server-side).",
                ],
            },
            { kind: "h", text: "Why we use it" },
            {
                kind: "ul",
                items: [
                    "To run the bot on your paired servers and answer in-game commands.",
                    "To show the live dashboard, map, devices, and chat.",
                    "To mirror team chat and alarms into Discord when you bind a channel.",
                    "To authenticate your account and enforce per-account limits.",
                    "To understand whether visitors use the public site (analytics only).",
                ],
            },
            { kind: "h", text: "Where data is stored" },
            {
                kind: "p",
                text:
                    "Service data is stored on servers in Germany (European Union). Steam data retrieved through the Steam Web API is stored in that same region, as required by the Steam Web API terms.",
            },
            { kind: "h", text: "Third parties" },
            {
                kind: "ul",
                items: [
                    "Valve / Steam for sign-in.",
                    "Facepunch / Google Firebase Cloud Messaging for Rust+ companion pairing and smart-alarm pushes.",
                    "Discord when you bind a channel or use Discord commands.",
                    "BattleMetrics for player tracking and server metadata (all BattleMetrics calls go through our gateway; your browser never talks to BattleMetrics directly).",
                    "DeepL for the !translate command when the operator has configured an API key.",
                ],
            },
            { kind: "h", text: "How long we keep it" },
            {
                kind: "ul",
                items: [
                    "Account, bot, and device data: until you delete your account or remove a bot.",
                    "Dashboard command log (chat_logs): until the start of the next calendar month (UTC), then dropped automatically.",
                    "The in-app command log panel shows the last 30 lines only; Discord keeps its own history if you mirror there.",
                    "Anonymous visit analytics: 30 days by default, then rotated off.",
                    "Sign-in session tokens: stored in your browser until you log out or the token expires.",
                ],
            },
            { kind: "h", text: "Your choices" },
            {
                kind: "ul",
                items: [
                    "Delete your account in User Settings. This removes your bots, credentials, chat logs, and configuration permanently.",
                    "Stop a bot from the dashboard without deleting the pairing.",
                    "Unbind Discord from User Settings or by rebinding elsewhere.",
                    "Do not link FCM credentials if you do not want pairing or alarm pushes through the companion app.",
                ],
            },
            { kind: "h", text: "Your rights" },
            {
                kind: "p",
                text:
                    "Depending on where you live, you may have rights to access, correct, delete, or restrict processing of your personal data, and to object or lodge a complaint with a supervisory authority. Account deletion covers most requests; for anything else, contact us through Discord support.",
            },
            { kind: "h", text: "Children" },
            {
                kind: "p",
                text:
                    "Rustbot is not directed at children under 13. Use requires a Steam account and compliance with Steam's terms.",
            },
        ],
    },

    {
        slug: "impressum",
        navLabel: "Impressum",
        title: "Impressum | Rustbot",
        description:
            "Provider information and contact details for Rustbot.",
        h1: "Impressum",
        intro: "Information pursuant to Section 5 DDG (Germany).",
        kind: "blocks",
        legal: true,
        blocks: [
            {
                kind: "p",
                text:
                    "Rustbot is an online service operated at rustbot.ccdray.com. It is not affiliated with or endorsed by Facepunch Studios.",
            },
            { kind: "h", text: "Service provider" },
            {
                kind: "p",
                text:
                    "Rustbot (hosted Rust+ companion service). The operator is the natural person responsible for this service. A postal address for legal service is available on request through the contact channels below.",
            },
            { kind: "h", text: "Contact" },
            {
                kind: "p",
                text:
                    "Fast contact: the Discord support server linked in the site footer (support, announcements, downtime notices). For privacy or legal requests that should not go through a public channel, ask for a direct contact method there.",
            },
            { kind: "h", text: "Responsible for content" },
            {
                kind: "p",
                text:
                    "The operator named above is responsible for content on this site under Section 18 (2) MStV.",
            },
            { kind: "h", text: "Liability for links" },
            {
                kind: "p",
                text:
                    "This site links to external pages (for example Discord and Steam). We have no influence over their content and assume no liability for external content. The respective provider is responsible for linked pages.",
            },
            { kind: "h", text: "Copyright" },
            {
                kind: "p",
                text:
                    "Content and design on rustbot.ccdray.com are protected by copyright. RUST is a registered trademark of Facepunch Studios Ltd.",
            },
        ],
    },
];

/** Just the ones with block content, for the footer's link map. */
export const MARKETING_PAGES = PUBLIC_PAGES.filter((page) => page.slug !== "" && !page.legal);
