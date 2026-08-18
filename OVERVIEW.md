# System Overview

How the four apps and the outside world interact. (Diagrams are Mermaid — they
render on GitHub and in most IDE markdown previews.)

## The big picture

```mermaid
flowchart LR
    subgraph Browser
        WEB["web (React SPA)<br/>dashboard + /admin"]
    end

    subgraph Stack["docker compose stack"]
        NGINX["nginx (serves SPA,<br/>proxies /api + /ws)"]
        BE["java-backend<br/>Spring Boot · source of truth<br/>users · bots · JWT · /admin API"]
        MONGO[("MongoDB")]
        BOT["node-bot<br/>bot runtime<br/>one Rust+ WS per bot<br/>one MapFeed per game server"]
        GW["bm-gateway<br/>SOLE BattleMetrics egress<br/>budget · cache · ban breaker · ledger"]
    end

    RUST["Rust game servers<br/>(Rust+ companion protocol)"]
    BM["BattleMetrics API"]
    DISCORD["Discord"]
    FCM["FCM push<br/>(Companion app pairing/alarms)"]

    WEB -->|"/api + /ws (same-origin)"| NGINX
    NGINX -->|"REST + status WS"| BE
    BE <-->|"documents"| MONGO
    BE -->|"REST: start/stop bots<br/>device + tracked-player persistence"| BOT
    BOT -->|"WS: running-status updates<br/>login as service account"| BE
    BE -->|"proxy /admin/bm"| GW
    BE -.->|"proxy /admin/runtime → /stats"| BOT
    BOT <-->|"Rust+ websocket per bot<br/>(chat, map, team, entities)"| RUST
    BOT -->|"/v1/* (roster, search, players)"| GW
    GW -->|"budgeted, cached,<br/>breaker-guarded HTTPS"| BM
    BOT <-->|"two-way chat bridge,<br/>status panel, slash commands"| DISCORD
    FCM -->|"pairing + smart-alarm pushes"| BOT
```

Key property: **nothing but `bm-gateway` may talk to BattleMetrics**, and all of a
game server's bots share **one** map fetch and **one** cached BM roster read.

## What flows where

| Interaction | Transport | What moves |
|---|---|---|
| web → backend | REST `/api/**` + WS `/ws` (nginx-proxied, same-origin) | login/JWT, bot CRUD, live running-status pushes, admin panel data |
| backend → node-bot | REST (`BOT_REST_URL`) | start/stop bot commands (bot docs incl. Rust+ token), server-name queries, `/stats` proxy |
| node-bot → backend | REST + status WS | service-account login, device/tracked-player persistence, running-bot set |
| node-bot → Rust server | Rust+ websocket (one per bot) | team chat in/out, map image + monuments, team info, entity toggles (map MARKERS are no longer sent by Rust+, see below) |
| node-bot → bm-gateway | REST `/v1/*` (`BM_GATEWAY_URL`) | server resolution, player search/profiles, the 1-per-minute roster read |
| bm-gateway → BattleMetrics | HTTPS (the only egress) | budgeted upstream calls; everything counted in the `/stats` ledger |
| node-bot ↔ Discord | discord.js gateway | channel↔team-chat mirror, `!`/slash commands, pinned status panel |
| Companion app → node-bot | FCM push | server pairing (creates bots), smart-alarm raid alerts |

## Why the bm-gateway exists (the ban story)

```mermaid
sequenceDiagram
    participant P as Player (team chat)
    participant B as node-bot (PlayerTracker)
    participant G as bm-gateway
    participant BM as BattleMetrics

    P->>B: !track "name"
    B->>G: GET /v1/servers/{id}/roster
    Note over G: cache miss → breaker closed?<br/>→ budget token (interactive queue)<br/>(/v1/players/search + /match were removed as unused budget drains)
    G->>BM: GET current player roster
    BM-->>G: candidates
    G-->>B: candidates (cached 60 s)
    B->>G: GET /v1/players/{id}?include=server (top candidates)
    G-->>B: per-server stats (30 s cache)
    B-->>P: "Now tracking X (currently online)."

    loop every 60 s (all bots on this server together)
        B->>G: GET /v1/servers/{id}/roster
        Note over G: 55 s TTL → N bots = 1 upstream call
        G->>BM: GET /servers/{id}?include=player
        G-->>B: online roster
        B-->>P: "X joined the server." (on transitions)
    end

    Note over G,BM: on 403 "error code: 1006" (IP ban):<br/>breaker OPENS for ALL traffic 30 min,<br/>callers get 503 {blocked, kind, until} instantly —<br/>zero further upstream calls.
```

## Shared per-server map (MapFeed)

The map is server-global, so one fetch serves every bot on a game server.

```mermaid
flowchart TB
    subgraph Server["Game server 1.2.3.4:28082"]
        MF["MapFeed (one per server)<br/>getMap via delegate socket<br/>monuments + geometry + JPEG"]
        B1["Bot A (team 1)"]
        B2["Bot B (team 2)"]
    end
    MF -->|"map geometry + image"| B1
    MF -->|"map geometry + image"| B2
    B1 -->|"delegate socket<br/>(failover to B if A drops)"| MF
```

`getMap` costs 5 Rust+ tokens, which is why this is shared and why the feed goes
completely silent once the geometry has landed: it makes no Rust+ call at all
until a wipe drops it. The JPEG is fetched on demand and cached by wipe
fingerprint, so every viewer after the first is free. Also shared: the BM roster,
via the gateway cache. **Never shared:** team info, deaths, tracked lists, and the
announcements themselves — every bot talks only to its own team.

**Map markers are gone (2026-08-04).** Facepunch stopped sending vending-machine
and event map markers over Rust+ (`rust_reboot/main` #159958), measured empty
against a live server. The 1.5s marker poll, the event announcements, the shop
commands and the shop/event map layers were deleted rather than shelved; git history
has what went and how to get it back.

**Third-party map data: also gone.** node-bot makes no request to
`api.rustmaps.com` or `content.rustmaps.com`, so the ore-node heatmap and the
water-well / god-rock layers are off the live map. What remains is a link out:
`gm/rustmapsLink.js` reads the rustmaps map id out of BattleMetrics' own payload
(one gateway call per wipe) and the dashboard renders a button under the map.

## Per-account limits

| Limit | Property (env) | Default | Enforced where |
|---|---|---|---|
| servers an account may pair | `app.max-bots-per-user` (`MAX_BOTS_PER_USER`) | 10 | both create paths, 409; re-pairing exempt |
| bots it may RUN at once | `app.max-running-bots-per-user` (`MAX_RUNNING_BOTS_PER_USER`) | 4 | dashboard start (409) and pairing (evicts) |

Owning a bot is free. Running one is a Rust+ websocket, a 1.5s team poll and one of
the game server's **five** connection slots per source IP — which is why the second
limit is the one that binds. It is **owner-scoped**: a bot spends its owner's quota
whoever presses start (a user it was shared with, an admin from the panel), and
`User.maxRunningBots` overrides the default for a single account, which is the hook
a subscription tier hangs off later.

The two paths that hit it answer differently on purpose:

- **A dashboard start refuses**, 409, body = the dialog text the SPA shows. Someone
  at a dashboard can see every bot they own and decide which one to stop.
- **An in-game pairing evicts.** That person is standing in a Rust server with no UI
  to answer a refusal with, so a slot is freed for them. `RustPlusService.makeRoom
  ForPairing` → `RunningBotQuota` picks the victim: a **hibernating** bot first (no
  teammate online for 24h — re-derived from the `lastTeamOnlineAt` the node-bot
  already persists, so the choice costs no extra call), otherwise the oldest
  `lastStartedAt`. The restore pass after a node-bot reconnect deliberately does not
  touch that stamp; it continues a run rather than beginning one.

The dashboard header counts the account's own running bots against the limit
("15 servers · 2 of 4 running") off `GET /bots/limits`.

## Friends, command roles and the dashboard ACL (2026-08-17)

In-game `!commands` are role-gated: anyone in team chat gets `!pop` `!time`
`!wipe` `!help`, everything else needs the bot OWNER's trust. The owner keeps
one **standing list** on their user doc (`trustedSteamIds` /
`officerSteamIds` — cross-wipe, every bot they own; chat grants the officer
tier with `!admin` / `!unadmin`); per-bot `!auth` grants
and the `!bypassauth` switch live on the bot doc and die with the wipe. The
gate itself runs in node-bot (`rustplus/commandAuth.js`) off the sender's
steamId; Discord ordinary commands stay ungated, Discord GRANT commands check
the author's linked Discord id. Friends (java-backend `friendships` /
`friend_requests` / `notifications` collections, `FriendService`) land on each
other's standing lists as trusted on accept, and a friend's dashboard is
auto-shared once their steamId has been on that bot's live team
(`bot.dashboardShareSteamIds`, fed by node-bot's team poll). Kicked for
space, or a new team after the leader went offline, does not take it away;
the owner drops it in settings (unfriend and untrust; either grant left in
place keeps the share). Trusted and admin teammates who are not friends
follow the same sticky rule. Wipe-auth is live-team only: they see that
bot's dashboard while on the group and lose it when they leave.
`BotAccessPolicy` is the one statement of the web ACL: canView (owner /
whitelist / admin / sticky friend-trust-admin share / wipe-auth on team),
canInput (standing list), canPower
(officers). Friend presence is ephemeral and in-memory only
(`PresenceService`) — "online" means "on the live team of a running bot",
nothing is written to a Steam-keyed collection.

## Who is looking at the site (visitor analytics)

`POST /analytics/collect` is the **only public unauthenticated write** in the
stack. The browser beacons a page view per route change and a label per click;
the backend appends them to `visits-YYYY-MM-DD.jsonl` on the `analytics_logs`
volume (`ANALYTICS_LOG_DIR`, unset = collection off), and `/admin/visitors`
folds the day files back into visitors, anonymous vs signed-in, top pages, top
clicks, and **how many visitors never tried to sign in** — the number the whole
thing exists for.

Why it is not derived from the nginx access log: an SPA route change is not an
HTTP request, so the log cannot tell someone who read three pages from someone
who bounced. Why it is a file and not a collection: it is public traffic,
written far more than read, disposable, and meant to be copied off the box and
grepped — and Mongo would put every anonymous visitor's IP in the backup.

What keeps a public writer safe: append-only to a file capped at
`ANALYTICS_MAX_MB_PER_DAY`, no read path, per-IP rate limit, every field
length-capped and stripped of control characters, `204` whatever happens, and
the IP and username resolved **server-side** so a beacon cannot claim to be
someone. `ANALYTICS_RETENTION_DAYS` (30) bounds how long addresses are kept.

The same pipeline feeds the admin console one `site.visit` line per visiting
**session** — not per page view. The console's web tab hides routine traffic
(successful assets and API calls, including the panel's own 10s poll) by
default; every 4xx/5xx and every page load always survives, and a toggle brings
the raw nginx tail back.

## Deployments

Two environments, **both on the home server** since 2026-08-04 — the cloud VPS
that held prod from 2026-07-28 was shut down and prod moved back.

| | dev (`docker-compose.dev.yml`) | prod (`docker-compose.prod.yml`) |
|---|---|---|
| directory | `/opt/stack/rustplus-mono` | `/opt/stack/rustplus-prod` |
| compose project | `rustplus-mono` | `rustplus-prod` |
| images | built from source on the box | pulled from GHCR, pinned to `${STACK_VERSION}` |
| containers | `dev-mongodb`, `dev-rustplusbackend`, `dev-rustplusapp`, `dev-rustplusweb`, `dev-bmgateway`, `dev-rustplusmgr` | the canonical names, unprefixed |
| web / backend ports | 5174 / 127.0.0.1:8081 | 5173 / 127.0.0.1:8080 |
| public | LAN only | `rustbot.ccdray.com`, via the home Cloudflare tunnel |
| database | a copy of prod's | live user data |
| Discord | its own dev bot token | the real bot token |
| BattleMetrics | via the Vercel relay | via the Vercel relay |
| deploys | after every change | only as a tagged release, on request |

Sharing a host is what forces the `dev-` prefix: container names are global to a
Docker host and host ports are exclusive. Prod keeps the canonical names so
`docker-compose.prod.yml` runs verbatim and a tagged release still rolls back by
re-pulling the previous tag. The cost is that **an unprefixed `docker` command on
this box now hits production**.

Both stacks also share one egress IP, which is why prod is back on the Vercel
relay for BattleMetrics (the residential address is blocked at BM's Cloudflare
edge) and why the Rust+ per-server connection ceiling is now spent by both.

A `test` stack existed until 2026-07-28 (containers `test-*`, ports 5174/8081)
and was deleted. Its old ports are the ones dev now uses; any reference to a
`test-*` container elsewhere is stale.
