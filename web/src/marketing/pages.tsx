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
//   * No em dashes in anything a visitor reads (house rule), EXCEPT the three
//     strings the site owner specified verbatim, which are marked where used.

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
    /** Visible <h1>. */
    h1?: string;
    /** Standfirst under the h1. */
    intro?: string;
    blocks?: Block[];
};

const CTA_NOTE =
    "Free during beta. Join the Discord and ask for access, and you will be approved.";

export const PUBLIC_PAGES: PublicPage[] = [
    {
        slug: "",
        navLabel: "Home",
        // Specified verbatim by the site owner, em dash included.
        title: "Rustbot — free hosted Rust+ Discord bot, no self-hosting",
        description:
            "Free hosted Rust+ bot: shop prices, heli and cargo alerts, upkeep, player tracking, live map. No Node.js, no VPS. In beta — join the Discord for access.",
        kind: "landing",
    },

    {
        slug: "free-rust-plus-discord-bot",
        navLabel: "Free access",
        title: "Free Rust+ Discord bot, hosted for you | Rustbot",
        description:
            "Rustbot is a free Rust+ Discord bot. We host it, so there is no Node.js, no VPS and no self-hosting. Free during beta: join the Discord and ask for access.",
        h1: "A free Rust+ Discord bot, hosted for you",
        intro: "What free means here, and how to get in.",
        kind: "blocks",
        blocks: [
            {
                kind: "p",
                text:
                    "Rustbot is free. Rustbot is hosted: it runs on our servers, not yours. There is nothing to self-host, which means no Node.js, no VPS, no Docker and no process of yours to keep alive. You sign in with Steam, pair your server from inside the game, and the bot is in your team chat.",
            },
            { kind: "h", text: "What it costs" },
            {
                kind: "p",
                text:
                    "Free during beta, and staying free for the next several months while we scale. Paid plans will come eventually. Beta users will get advance notice before anything changes.",
            },
            {
                kind: "p",
                text:
                    "There is no card to enter, no trial clock and no feature held back behind a placeholder upgrade button. Everything on this site is what a beta account gets today.",
            },
            { kind: "h", text: "How to get access" },
            {
                kind: "p",
                text:
                    "Access is by invite during beta: join the Discord and you will be approved. Approval hands you a sign-up link; you sign in through Steam and you are in.",
            },
            {
                kind: "p",
                text:
                    "Invites exist because every running bot holds a real connection to a real Rust server, and we would rather grow inside what the platform can carry than hand out accounts we cannot serve. It is a queue, not a filter, and it moves.",
            },
            { kind: "h", text: "What free covers" },
            {
                kind: "ul",
                items: [
                    "Around 40 in-game commands in team chat, from shop lookups to smart switches.",
                    "Four bots running at the same time on one account. Pair as many servers as you like and choose which are on.",
                    "The live dashboard: map, teammates, events, tracked players, switches, chat.",
                    "The Discord bridge: team chat mirrored into a channel, commands usable from there.",
                    "Raid alarms through the Rust+ companion push, and event alerts in chat.",
                ],
            },
            { kind: "note", text: CTA_NOTE },
        ],
    },

    {
        slug: "hosted-rust-plus-bot",
        navLabel: "Why Rustbot",
        title: "Hosted Rust+ bot: nothing to run, nothing to update | Rustbot",
        description:
            "A hosted Rust+ bot built fresh: one bot per team, one shared poll per server, a live map in the browser. Nothing to install, nothing to keep alive. Free in beta.",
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
            { kind: "h", text: "One bot per team, not one per player" },
            {
                kind: "p",
                text:
                    "A Rust server accepts a limited number of companion connections from one source, and every bot spends one. So Rustbot serves a whole team from a single connection: your teammates all get the same announcements, in the same team chat, and nobody has to run their own copy. Pair a server that a teammate already covers and the bot politely stays off rather than doubling every message.",
            },
            { kind: "h", text: "One poll per server, however many teams" },
            {
                kind: "p",
                text:
                    "Map markers are the same for everybody on a game server, so Rustbot reads them once and fans the result out to every team on that server. Heli, cargo, oil rig calls and vending machines all come from one shared read. It is why the bot can watch the map closely without being a burden on the game server, and it is invisible to you except that it works.",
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
                    ["Shop lookups", "Search every vending machine on the map from chat, by item or by the currency you want to pay in."],
                    ["Event alerts", "Patrol helicopter, cargo ship and oil rig calls, announced with the grid they are in."],
                    ["Upkeep alerts", "A warning before a tool cupboard runs dry, and again when it has."],
                    ["Player tracking", "Join and leave notices for players you name, plus when they were last seen."],
                    ["Smart devices", "Switches, alarms and storage monitors, flipped from chat or from the dashboard."],
                    ["Live map", "Teammates, events and shops on the real server map, in a browser tab."],
                    ["Discord bridge", "Team chat mirrored into a channel, and commands usable from there."],
                ],
            },
            { kind: "note", text: CTA_NOTE },
        ],
    },

    {
        slug: "rust-shop-prices",
        navLabel: "Shop prices",
        title: "Rust shop prices from team chat | Rustbot",
        description:
            "Search every vending machine on the map from Rust team chat. Ask what an item costs, who sells it, and what to price against. No walking, no map scrolling.",
        h1: "Shop prices, without the walk",
        intro: "Every vending machine on the map, searched from team chat.",
        kind: "blocks",
        blocks: [
            {
                kind: "p",
                text:
                    "Finding a seller in Rust normally means running a lap of the map and reading signs. Rustbot already has every vending machine on the server in memory, so asking is a line of chat and the answer names the grid.",
            },
            { kind: "h", text: "Ask what it costs" },
            {
                kind: "chat",
                rows: [
                    {
                        who: "jonte",
                        said: '!find "rocket"',
                        reply: ["Rocket: 380 Scrap in Y11", "Rocket: 1200 Sulfur in S11"],
                    },
                    {
                        who: "kez",
                        said: '!price scrap "garage door"',
                        reply: "Garage Door: 75 Scrap in O15",
                    },
                ],
            },
            {
                kind: "p",
                text:
                    "!find lists up to five buying options for an item, whatever the seller is asking to be paid in. !price narrows that to one currency, for when you know what you are carrying.",
            },
            { kind: "h", text: "Price your own shop" },
            {
                kind: "p",
                text:
                    "!compete answers the other side of the question: what is the going rate, so what do I have to beat. It gives the cheapest listing per main currency, with the grid it is in.",
            },
            {
                kind: "p",
                text:
                    "Two details matter there and both are handled. Prices are compared per item, so a shop selling two for 300 competes at 150 rather than 300. Blueprints are excluded, because a blueprint is a different good from the item and pricing against one would mislead you.",
            },
            { kind: "h", text: "Watch for a listing" },
            {
                kind: "p",
                text:
                    "!watch names an item you want and the bot tells you when one shows up in a shop, so you can stop checking. !watchlist shows what you are watching and !unwatch drops it. The list survives restarts.",
            },
            {
                kind: "note",
                text:
                    "All of this reads the map data the bot already collects, so a shop lookup costs the game server nothing extra. " +
                    CTA_NOTE,
            },
        ],
    },

    {
        slug: "rust-heli-cargo-timers",
        navLabel: "Heli and cargo",
        title: "Rust heli and cargo timers in team chat | Rustbot",
        description:
            "Patrol helicopter and cargo ship announced in Rust team chat with the grid they are in, plus oil rig calls and a heads-up when the crates are lootable.",
        h1: "Heli, cargo and oil rig, announced",
        intro: "Where it is, when it left, and when the crates open.",
        kind: "blocks",
        blocks: [
            {
                kind: "p",
                text:
                    "Server events are the things you find out about too late. Rustbot watches the map for them and says so in team chat, with the grid, while you are still doing something else.",
            },
            { kind: "h", text: "While it is happening" },
            {
                kind: "chat",
                rows: [
                    { who: "Rustbot", said: "Patrol Helicopter is in D8." },
                    { who: "Rustbot", said: "Cargo Ship is in R4." },
                    { who: "Rustbot", said: "Large Oil Rig has been called." },
                ],
            },
            {
                kind: "p",
                text:
                    "Ask at any time instead: !heli and !cargo answer with the current grid, or how long ago it left if it is gone. !small and !large answer how long since that rig was last called.",
            },
            { kind: "h", text: "When the loot is actually worth walking to" },
            {
                kind: "p",
                text:
                    "Rust gives no event for a crate unlocking, so Rustbot times it from the thing it can see. An oil rig call means the crate is lootable a set time later, and it says so when that moment arrives. A helicopter shot down over the map means crates once the fire burns out, and it says that too.",
            },
            {
                kind: "p",
                text:
                    "It also tells the two heli endings apart. One that vanishes off the edge of the map timed out and flew away, and there is nothing to collect. One that goes down on the map left a crash site, and the announcement names the grid.",
            },
            { kind: "h", text: "New shops, as they appear" },
            {
                kind: "p",
                text:
                    "A vending machine appearing is announced with its grid, so a restock near you is not something you find next time you happen to run past.",
            },
            { kind: "note", text: CTA_NOTE },
        ],
    },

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
                    "Losing a base to upkeep is losing it to admin work. Pair a storage monitor to a tool cupboard and Rustbot reads what is left in it, then speaks up in team chat while there is still time to do something.",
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
                    "That is deliberately quiet. An earlier version warned a day ahead, which is the normal state of a tool cupboard, so it fired constantly and everybody learned to ignore it. Refill the cupboard and the warning re-arms itself for next time.",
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
            { kind: "note", text: CTA_NOTE },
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
                    CTA_NOTE,
            },
        ],
    },

    {
        slug: "rust-live-map",
        navLabel: "Live map",
        title: "Live Rust map in your browser | Rustbot",
        description:
            "A live map of your Rust server in a browser tab: teammates, patrol heli, cargo, vending machines and monuments, next to your switches, chat and tracked players.",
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
                    "Patrol helicopter and cargo ship while they are on the map.",
                    "Vending machines, with the sell orders of any one you click.",
                    "Monuments, labelled, and the grid under everything.",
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
                    "The event history: what happened, where, and how long ago.",
                ],
            },
            { kind: "h", text: "Kind to the game server" },
            {
                kind: "p",
                text:
                    "The map image is fetched once per wipe and cached, and marker updates come from the single shared read the bot already does for the whole server. Opening the dashboard does not multiply the load, however many of you have it open.",
            },
            { kind: "note", text: CTA_NOTE },
        ],
    },

    {
        slug: "rust-plus-bot-commands",
        navLabel: "Commands",
        title: "Rust+ bot commands: the full list | Rustbot",
        description:
            "Every Rustbot command for Rust team chat and Discord: shop prices, heli and cargo, upkeep, tracking, smart switches, groups, translation. Around 40 of them.",
        kind: "docs",
    },
];

/** Just the ones with block content, for the footer's link map. */
export const MARKETING_PAGES = PUBLIC_PAGES.filter((page) => page.slug !== "");
