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
        BOT["node-bot<br/>bot runtime<br/>one Rust+ WS per bot<br/>one MarkerFeed per game server"]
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
    BOT <-->|"Rust+ websocket per bot<br/>(chat, markers, team, entities)"| RUST
    BOT -->|"/v1/* (roster, search, players)"| GW
    GW -->|"budgeted, cached,<br/>breaker-guarded HTTPS"| BM
    BOT <-->|"two-way chat bridge,<br/>status panel, slash commands"| DISCORD
    FCM -->|"pairing + smart-alarm pushes"| BOT
```

Key property: **nothing but `bm-gateway` may talk to BattleMetrics**, and all of a
game server's bots share **one** marker poll and **one** cached BM roster read.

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

## Shared per-server polling (MarkerFeed)

> ⚠️ **The marker poll is STOPPED since 2026-08-04.** Facepunch stopped sending
> vending-machine and event map markers over Rust+ (`rust_reboot/main` #159958),
> measured empty against a live server. `MarkerFeed.tick()` no longer calls
> `getMapMarkers`; it still fetches the map GEOMETRY (monuments, dimensions,
> background), which is what the dashboard map needs and which still arrives.
> Everything below describes what the feed does when the markers come back, and
> what the code still contains — see `node-bot/rustplus/shelvedCommands.js`.

```mermaid
flowchart TB
    subgraph Server["Game server 1.2.3.4:28082"]
        MF["MarkerFeed (one per server)<br/>getMapMarkers via delegate socket (STOPPED, see above)<br/>heli/cargo/vending/oil state"]
        B1["Bot A (team 1)"]
        B2["Bot B (team 2)"]
    end
    MF -->|"events fan out"| B1
    MF -->|"events fan out"| B2
    B1 -->|"delegate socket<br/>(failover to B if A drops)"| MF
    B1 -->|"announce to TEAM 1 chat"| T1["Team 1"]
    B2 -->|"announce to TEAM 2 chat"| T2["Team 2"]
```

Shared: vending machines, heli, cargo, CH47/oil calls, event history, the BM roster
(via the gateway cache). **Never shared:** team info, deaths, tracked lists, type-1
player markers (each account only sees its own team), and the announcements
themselves — every bot talks only to its own team.

**Third-party map data: also gone (2026-08-04).** node-bot no longer makes any
request to `api.rustmaps.com` or `content.rustmaps.com`, so the ore-node heatmap
and the water-well / god-rock layers are off the live map. What remains is a link
out: `gm/rustmapsOverlay.js` `getMapUrl()` reads the rustmaps map id out of
BattleMetrics' own payload (one gateway call per wipe, then cached to
`refs.json`) and the dashboard renders a button under the map. `RUSTMAPS_API_KEY`
is unused as a result.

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

Two environments on two machines:

| | dev (`docker-compose.dev.yml`) | prod (`docker-compose.prod.yml`) |
|---|---|---|
| machine | the home server | the cloud VPS |
| images | built from source on the box | pulled from GHCR, pinned to `${STACK_VERSION}` |
| containers | `mongodb`, `rustplusbackend`, `rustplusapp`, `rustplusweb`, `bmgateway`, `rustplusmgr` | the same names |
| web / backend ports | 5173 / 127.0.0.1:8080 | 5173 / 127.0.0.1:8080 |
| database | a copy of prod's | live user data |
| Discord | its own dev bot token | the real bot token |
| deploys | after every change | only as a tagged release, on request |

A `test` stack existed until 2026-07-28 (containers `test-*`, ports 5174/8081)
and was deleted. Any reference to it elsewhere is stale.
