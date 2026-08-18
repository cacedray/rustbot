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
    | { kind: "email"; address: string }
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
                    "Friends and a trust list, so not everyone in team chat can run every command.",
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
                    ["Friends and trust", "Team chat commands other than pop, time, wipe and help need the owner's trust."],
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
        slug: "rust-team-friends",
        navLabel: "Friends and trust",
        title: "Rust team friends and command trust | Rustbot",
        description:
            "Team chat commands like tracking and switches need the owner's trust. Add a teammate with !trust or !admin, or as a friend on the dashboard.",
        h1: "Trust decides who can run the bot",
        intro: "Pop, time, wipe and help stay open. Everything else needs the owner to say so.",
        kind: "blocks",
        blocks: [
            {
                kind: "p",
                text:
                    "A stranger who joins the team for a raid can still type !pop. They cannot !track the neighbours or flip a smart switch. The owner grants that: permanently with !trust or !admin, for this wipe with !auth, or by accepting a friend on the dashboard.",
            },
            {
                kind: "chat",
                rows: [
                    {
                        who: "rando",
                        said: "!t lights",
                        reply: "That command needs trust. Ask the owner or an admin.",
                    },
                    {
                        who: "nils",
                        said: "!trust rando",
                        reply: "Trusted rando. They can use bot commands on every server you run.",
                    },
                ],
            },
            { kind: "h", text: "What each grant does" },
            {
                kind: "table",
                head: ["Grant", "What it does"],
                rows: [
                    ["!trust", "Commands on every server you run. Survives wipes. Owner only."],
                    [
                        "!admin",
                        "Trust, plus they can !auth teammates and start or stop bots the dashboard already shows them. Owner only.",
                    ],
                    ["!auth", "Commands until this map wipes, on this bot only. Dashboard only while they are on that team. Owner or admin."],
                    [
                        "Friend",
                        "Both accounts land on each other's trusted lists. Once they have been on that bot's team, they keep its dashboard until you remove them in settings.",
                    ],
                ],
            },
            {
                kind: "p",
                text:
                    "In chat, !trust, !admin and !auth match a name currently in the team. Friends are added by Rustbot username on the dashboard, even if they are not in the group yet.",
            },
            { kind: "h", text: "Friends" },
            {
                kind: "p",
                text:
                    "Send a request from the dashboard by their Rustbot username. On accept, each of you is trusted on the other's bots: commands in team chat, on every server that person runs, surviving wipes. The first time they are on a bot's team, that bot's dashboard stays on their account even if they get kicked for space or a new team forms. Friendship alone does not open a server they have never been on.",
            },
            {
                kind: "p",
                text:
                    "To take the dashboard away, remove them in the friends panel: drop the friendship and drop trust. Either one left in place keeps the share. Someone you only !auth sees the dashboard while they are on that team, and loses it when they leave. A teammate you trusted or made admin without adding as a friend keeps the dashboard the same way a friend does.",
            },
            { kind: "h", text: "Discord is a different gate" },
            {
                kind: "p",
                text:
                    "Ordinary commands from a bound Discord channel follow who can post there, not the standing list. Grant commands still check that the Discord account is linked to the owner or an admin.",
            },
            { kind: "h", text: "Turning the gate off" },
            {
                kind: "p",
                text:
                    "!bypassauth lets everyone in team chat use commands until wipe. !unbypassauth puts the gate back. !trust and !admin stay with the owner either way.",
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
        title: "Privacy | Rustbot",
        description:
            "What Rustbot stores, who else can see it, and how to delete your account.",
        h1: "Privacy",
        intro: "What we store, who else can see it, and how to delete your account. Last updated August 2026.",
        kind: "blocks",
        legal: true,
        blocks: [
            {
                kind: "p",
                text:
                    "Rustbot is a hosted Rust+ service at rustbot.ccdray.com. It is run by one person. For questions about this page, email cacedray@gmail.com or use the Discord server linked in the footer.",
            },
            { kind: "h", text: "What we store" },
            {
                kind: "p",
                text:
                    "When you sign in we keep your SteamID64, your Steam display name, and the username you pick here. Pairing a server stores what the bot needs to stay connected: the server address, the companion token, device names, and a Discord channel if you bind one. Linking Rust+ in User Settings stores companion credentials so pairing and raid alarms can reach the bot. Pairing Discord stores your Discord account id.",
            },
            {
                kind: "p",
                text:
                    "The bot also sees your team: names, Steam ids, map positions, and team chat. That is how the dashboard, the command log, and a bound Discord channel work. If you track a player we store their BattleMetrics id and the name you used. Those people did not sign up. That data sits on your bot, is not sold, and is deleted with the bot or the account.",
            },
            {
                kind: "p",
                text:
                    "If you add a friend we store the friendship and any pending request, keyed to both accounts. A bot also remembers which Steam ids have been on its team as a friend, trusted player, or admin, so their dashboard share survives them leaving the group. Whether someone is online on a live team right now is not stored; the panel computes it while it is open.",
            },
            { kind: "h", text: "Where it lives" },
            {
                kind: "p",
                text: "On servers in Germany, in the European Union.",
            },
            { kind: "h", text: "Who else sees it" },
            {
                kind: "ul",
                items: [
                    "Steam, when you sign in.",
                    "Facepunch and Google, if you link the companion app (pairing and raid alarms).",
                    "Discord, if you bind a channel or pair your Discord account.",
                    "BattleMetrics, for player tracking and server info. Our servers call them; your browser does not.",
                ],
            },
            { kind: "h", text: "How long" },
            {
                kind: "ul",
                items: [
                    "Account, bots, devices, and friendships until you delete them.",
                    "The dashboard command log until the start of the next calendar month (UTC). The panel itself only shows the last 30 lines. Discord keeps its own history if you mirror there.",
                    "The sign-in token in your browser until you log out or it expires.",
                ],
            },
            { kind: "h", text: "Deleting it" },
            {
                kind: "p",
                text:
                    "User Settings has Delete account. That removes the account, bots, credentials, command log, configuration, and friendships. It does not undo messages already sent to Discord. You can stop a bot from the dashboard without deleting the pairing.",
            },
            {
                kind: "p",
                text:
                    "You can also ask for a copy of what we hold, or to have it corrected or deleted, by emailing cacedray@gmail.com. Deleting the account is the usual way. If you want to complain to a data-protection authority, that is your right too.",
            },
        ],
    },

    {
        slug: "impressum",
        navLabel: "Impressum",
        title: "Impressum | Rustbot",
        description: "Who runs Rustbot, and how to reach them.",
        h1: "Impressum",
        intro: "Who runs this site, and how to reach them.",
        kind: "blocks",
        legal: true,
        blocks: [
            {
                kind: "p",
                text:
                    "Rustbot is the hosted Rust+ service at rustbot.ccdray.com. It is not affiliated with or endorsed by Facepunch Studios.",
            },
            { kind: "h", text: "Contact" },
            { kind: "email", address: "cacedray@gmail.com" },
            {
                kind: "p",
                text: "Discord: the support server linked in the site footer.",
            },
            {
                kind: "p",
                text:
                    "Email is the right place for privacy or legal mail. Discord is the right place for support and downtime.",
            },
            {
                kind: "p",
                text:
                    "A postal address is not published on this page. Ask by email if you need one.",
            },
        ],
    },
];

/** Just the ones with block content, for the footer's link map. */
export const MARKETING_PAGES = PUBLIC_PAGES.filter((page) => page.slug !== "" && !page.legal);
