# RustPlus

> **[OVERVIEW.md](OVERVIEW.md)** — diagrams of how the systems interact (architecture,
> BattleMetrics flow, shared polling, the dev and prod environments).

Monorepo for a self-hostable Rust+ companion platform. Four apps work together to
run automated bots on Rust game servers, expose a control API/dashboard (with an
admin panel), gate all BattleMetrics traffic through one budgeted egress, and bridge
in-game events to Discord.

## Apps

| Path | App | Stack | Role |
|------|-----|-------|------|
| [`node-bot/`](node-bot/) | Bot runner | Node.js (Express, discord.js, rustplus.js) | Stateless runtime. Runs one Rust+ websocket bot per server (map polling shared per game server via MarkerFeed), listens to FCM push notifications, bridges team chat ↔ Discord, and exposes a REST + status-websocket control surface. |
| [`java-backend/`](java-backend/) | Backend | Java 17 / Spring Boot 3.5 + MongoDB | Source of truth. Users, JWT auth, bot/server credentials, Rust+ & FCM credentials, Discord pairings, role-gated `/admin` API. Tells the bot runner which servers to start/stop. |
| [`bm-gateway/`](bm-gateway/) | BattleMetrics gateway | Node.js (Express) | The stack's ONLY BattleMetrics egress: holds the BM token, enforces a global request budget, caches/dedupes (N bots on one server = 1 upstream roster call), trips a global ban-aware circuit breaker, and exposes a `/stats` request ledger. |
| [`web/`](web/) | Dashboard | React 19 + Vite + TypeScript | User-facing dashboard + `/admin` panel (bots overview, BM ledger, runtime state) that talks to the backend. |

Side piece: [`browser-extension/`](browser-extension/) — a tiny MV3 extension for the
dashboard's per-user **Link with Rust+** Steam-login flow. It captures the auth token
Facepunch only hands to the mobile app's WebView and gives it to the dashboard, which
then registers FCM/Expo/Rust+ server-side (no more `fcm-register` CLI + config.json
upload). See its [README](browser-extension/README.md).

## How they fit together

```
        ┌───────────┐        REST + WS        ┌──────────────┐
        │    web     │ ─────────────────────▶ │  java-backend │
        │ (+ /admin) │ ◀───────────────────── │ (Spring/Mongo)│
        └───────────┘                         └───┬──────┬───┘
                                    start/stop     │      │ /admin proxies
                                    + status WS    ▼      ▼
                                            ┌──────────────┐      ┌────────────┐
                              Rust+ WS ◀─── │   node-bot    │ ───▶ │ bm-gateway │ ──▶ BattleMetrics
                        (one MarkerFeed     │ (Node runtime)│      │ budget/ban │      (budgeted)
                         per game server)   └───────┬──────┘      │ breaker    │
                                                    │ discord.js   └────────────┘
                                                    ▼
                                                 Discord
```

- The **backend** holds all persistent state, authenticates everything with JWT, and
  serves the admin panel (`admin` authority via the `ADMIN_USERS` bootstrap).
- The **node-bot** logs into the backend on boot (service account), starts/stops
  per-server bots on command, shares one map-marker poll per game server, and never
  talks to BattleMetrics directly.
- The **bm-gateway** is the single choke point for BattleMetrics: hard budget, cache,
  global circuit breaker (a Cloudflare ban blocks ALL traffic instantly), request
  ledger for oversight.
- The **web** dashboard is the human control panel; `/admin` shows every bot, the BM
  ledger and runtime state, with start/stop controls.

## Deployments

Two environments, and only two:

| | machine | compose file | how it deploys |
|---|---|---|---|
| **dev** | the home server | `docker-compose.dev.yml` | builds from source, `git pull` + `up -d --build` |
| **prod** | the cloud VPS | `docker-compose.prod.yml` | pulls published images pinned to `${STACK_VERSION}` |

Same container names on both (`mongodb`, `rustplusbackend`, `rustplusapp`,
`rustplusweb`, `bmgateway`, `rustplusmgr`) — they are different machines, so the
names never collide, and the wiring contract stays identical.

A third `test` stack existed until 2026-07-28 and is gone: containers, network
and compose file. If you find it referenced anywhere, that text is stale.

## Local development

Each app is currently run independently. See each app's own files for now:

- `node-bot/` — `npm install` then `npm run start` (runs `patch-proto.js` first). Needs `node-bot/.env`.
- `java-backend/` — `./gradlew bootRun`. Needs MongoDB and the env vars referenced in `src/main/resources/application.properties`.
- `bm-gateway/` — `npm install` then `npm run start`. Env: `BATTLEMETRICS`, `BM_MAX_RPM`, `BM_DISABLED`, `BM_CONTACT`.
- `web/` — `npm install` then `npm run dev`. Needs `web/.env`.

> Secrets live in per-app `.env` files (gitignored). `application.properties` reads
> everything from environment variables — no secrets are committed.

## Status

Freshly consolidated from three previously separate repos
(`RustPlusBot`, `RustPlusBackend`, `RustWebSite`). Refactoring toward a clean,
multi-tenant, hostable setup is in progress.
