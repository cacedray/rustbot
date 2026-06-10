# RustPlus

Monorepo for a self-hostable Rust+ companion platform. Three apps work together to
run automated bots on Rust game servers, expose a control API/dashboard, and bridge
in-game events to Discord.

## Apps

| Path | App | Stack | Role |
|------|-----|-------|------|
| [`node-bot/`](node-bot/) | Bot runner | Node.js (Express, discord.js, rustplus.js) | Stateless runtime. Runs one Rust+ websocket bot per server, listens to FCM push notifications, bridges team chat ↔ Discord, and exposes a REST + status-websocket control surface. |
| [`java-backend/`](java-backend/) | Backend | Java 17 / Spring Boot 3.5 + MongoDB | Source of truth. Users, JWT auth, bot/server credentials, Rust+ & FCM credentials, Discord pairings. Tells the bot runner which servers to start/stop. |
| [`web/`](web/) | Dashboard | React 19 + Vite + TypeScript | User-facing dashboard that talks to the backend. |

## How they fit together

```
        ┌───────────┐        REST + WS        ┌──────────────┐
        │    web     │ ─────────────────────▶ │  java-backend │
        │  (React)   │ ◀───────────────────── │ (Spring/Mongo)│
        └───────────┘                         └───────┬──────┘
                                                       │ REST (start/stop bots)
                                                       │ + status websocket
                                                       ▼
                                               ┌──────────────┐    Rust+ WS
                                               │   node-bot    │ ─────────────▶ Rust servers
                                               │ (Node runtime)│ ◀──── FCM push (Companion app)
                                               └───────┬──────┘
                                                       │ discord.js
                                                       ▼
                                                    Discord
```

- The **backend** holds all persistent state and authenticates everything with JWT.
- The **node-bot** logs into the backend on boot (service account), then starts/stops
  per-server bots on command and reports running status over a websocket.
- The **web** dashboard is the human control panel over the backend.

## Local development

Each app is currently run independently. See each app's own files for now:

- `node-bot/` — `npm install` then `npm run start` (runs `patch-proto.js` first). Needs `node-bot/.env`.
- `java-backend/` — `./gradlew bootRun`. Needs MongoDB and the env vars referenced in `src/main/resources/application.properties`.
- `web/` — `npm install` then `npm run dev`. Needs `web/.env`.

> Secrets live in per-app `.env` files (gitignored). `application.properties` reads
> everything from environment variables — no secrets are committed.

## Status

Freshly consolidated from three previously separate repos
(`RustPlusBot`, `RustPlusBackend`, `RustWebSite`). Refactoring toward a clean,
multi-tenant, hostable setup is in progress.
