# Rustbot

> [!WARNING]
> **This project is shut down (16 December 2026).**
>
> Facepunch has changed its stance on third-party Rust+ companion bots and has started
> blocking the ones that automate too much. Rustbot got flagged, as far as I can tell
> for its camera feature, which opened and steered in-game cameras automatically, and
> the VPS it ran on had its IP banned from the Rust+ servers. Facepunch was already
> limiting Rust+ connections on top of that, so I decided to put the project to rest and
> shut it off.
>
> Nothing runs anymore. The code stays here as it was on the last day.

Rustbot was a hosted Rust+ bot. One person on a Rust team paired it in game, and the whole
team got alerts, chat commands, a Discord bridge and a live map in the browser, with
nothing to install.

## What is Rust+?

[Rust](https://rust.facepunch.com/) is a multiplayer survival game by Facepunch Studios.
Rust+ is its official companion app. You pair your account with a game server from inside
the game, and from then on the app can:

- show the server map and where your teammates are
- read and send team chat
- flip smart switches and get smart alarm notifications (raid alerts)
- read storage monitors, for example how long a tool cupboard's upkeep lasts

The app talks to the game server over a websocket protocol. Anything that speaks that
protocol can do what the app does, and that is what a Rust+ bot is: a program that pairs
like a phone and then lives in your team chat.

## What Rustbot offered

**In team chat.** Commands everyone on the team could use, answered in the game's own
chat:

| Area | Commands |
|---|---|
| Server | `!pop`, `!time`, `!wipe`, `!online`, `!teamtimes` |
| Upkeep | `!upkeep` (every tool cupboard, or one by name) plus a warning before upkeep runs out |
| Smart devices | `!toggle`, `!devices`, device groups (`!newgroup`, `!groups`, ...) |
| Player tracking | `!track`, `!untrack`, `!tracklist`, track groups (`!tgnew`, `!tgroups`, ...) |
| Team | `!promote`, `!translate`, `!discord` |

On top of the commands, the bot posted on its own: raid alarms with the name you gave the
alarm, deaths with the grid square, teammates coming online or going offline, and join
and leave notices for tracked players.

**In Discord.** Team chat mirrored into a channel both ways, the same commands as slash
commands, and a pinned status panel.

**In the browser.** A dashboard with the live map and your team on it, the switch panel,
tracked players, the chat log, and a 3D camera view that rebuilt what a Rust+ camera or
drone had seen. A small browser extension handled linking your Rust+ account through the
official Steam login.

## How it fits together

Four apps, one Docker Compose stack:

```mermaid
flowchart LR
    subgraph Browser
        WEB["web<br/>dashboard + admin panel"]
    end

    subgraph Stack["docker compose stack"]
        BE["java-backend<br/>users, bots, auth<br/>source of truth"]
        MONGO[("MongoDB")]
        BOT["node-bot<br/>one Rust+ socket per bot<br/>one shared map per server"]
        GW["bm-gateway<br/>the only BattleMetrics client<br/>budget, cache, breaker"]
    end

    RUST["Rust game servers<br/>(via Facepunch's Rust+ relay)"]
    BM["BattleMetrics API"]
    DISCORD["Discord"]
    FCM["Push notifications<br/>(pairing, smart alarms)"]

    WEB -->|"REST + websocket"| BE
    BE <--> MONGO
    BE -->|"start / stop bots"| BOT
    BOT -->|"status updates"| BE
    BOT <-->|"team chat, map,<br/>team info, devices"| RUST
    BOT -->|"player lookups"| GW
    GW --> BM
    BOT <-->|"chat bridge,<br/>slash commands"| DISCORD
    FCM -->|"pairing + alarms"| BOT
```

| Path | What it is |
|---|---|
| [`node-bot/`](node-bot/) | The bot runtime (Node.js, discord.js, rustplus.js). Holds the Rust+ connections, answers commands, listens for push notifications, bridges Discord. |
| [`java-backend/`](java-backend/) | The source of truth (Java 17, Spring Boot, MongoDB). Accounts, Steam login, bots and their credentials, the admin API. Tells node-bot what to run. |
| [`bm-gateway/`](bm-gateway/) | The only part allowed to call BattleMetrics, used for player tracking. One request budget, a shared cache so ten bots on one server cost one call, and a circuit breaker. |
| [`web/`](web/) | The dashboard (React, Vite, TypeScript). Live map, devices, tracking, chat log, camera view, admin panel. |
| [`browser-extension/`](browser-extension/) | Hands the Rust+ token from Facepunch's Steam login to the dashboard. |

Two rules shaped most of the design:

- **Nothing but bm-gateway talks to BattleMetrics.** Every lookup goes through one budget
  and one cache, so the stack can never send more than its share.
- **Bots on the same game server share what is shared.** The map is fetched once per
  server, not once per bot. Team data, tracked players and announcements stay per team.

[OVERVIEW.md](OVERVIEW.md) has the longer version with more diagrams, and
[docs/rustplus-relay.md](docs/rustplus-relay.md) and [docs/camera.md](docs/camera.md)
cover the Rust+ relay and the camera view.

## History

The project started in April 2025 as three separate repositories, the bot, a website and
a backend, written by hand. In June 2026 they were merged into this one, and most of the
work after that was done together with [Claude Code](https://claude.com/claude-code). The
full history of all three is kept in this repository's log.

## Running it

It is not meant to be run anymore: Rust+ access for bots like this one is effectively
gone. Each app still builds and tests on its own (`npm test` in `node-bot/` and
`bm-gateway/`, `./gradlew test` in `java-backend/`, `npx tsc --noEmit` in `web/`), and
`docker-compose.dev.yml` shows how the stack was wired.

---

Rustbot is not affiliated with or endorsed by Facepunch Studios. Rust and Rust+ are
trademarks of Facepunch Studios.
