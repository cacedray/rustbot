# Rust+ through Facepunch's relay

**Status 2026-11-07: being built on dev. Not on prod.** This file is the contract
the node-bot, backend and web changes are built against, and the record of what
was measured. If code and this file disagree, one of them is a bug.

---

## 1. What Facepunch changed (measured, not inferred)

- **Direct connections to a game server's Rust+ port are removed on purpose.**
  Facepunch commit `#168162` (2026-10-15, branch `rustplus_remove_direct`):
  *"Remove support for direct connections to the Rust+ websocket, not used
  anymore"*, merged to `main` as `#170307` on 2026-11-04.
- **It shipped in a server-only hotfix**, Steam build `26479619`, `public` at
  **2026-11-06 10:06Z**. The 2026-11-05 wipe build still accepted direct; bots on
  Facepunch EU and Rusty Moose US reconnected after their wipe restarts and died at
  the first restart after 10:06Z (FP EU 10:27Z, Moose US 15:00Z).
- **Servers still on the wipe build keep accepting direct** until they take the
  hotfix (server-only hotfixes are optional for owners). 2026-11-06 22:00Z: Rustafied,
  Rustopia, Rusty Moose EU, WARBANDITS still accepted direct.
- **What a closed direct port looks like:** TCP accepts and holds an idle
  connection; the moment the HTTP upgrade request arrives the server closes it
  (FIN/RST, no response). `ws` reports `socket hang up` or `ECONNRESET`. Same from
  the VPS and the home IP, so it is not an IP block. No path or subprotocol changes it.
- **Pairing pushes from updated servers carry no `ip`/`port`.** Body keys:
  `id,name,desc,img,logo,url,playerId,playerToken,type`. `id` is the server's relay
  id (a GUID). Pushes from servers still on the wipe build carried `ip,port` as well.
  Today the backend answers such a push with HTTP 403 and nothing is created.
- **The old proxy `wss://companion-rust.facepunch.com/game/{ip}/{port}` answers 418
  to everything.** Dead.

## 2. The relay protocol (measured 2026-11-06 23:30Z, owner's own account)

```
URL          wss://companion-rust.facepunch.com/socket/{serverId}
subprotocols ["rustplus.auth.v1", base64url_nopad(utf8(authToken))]
messages     unchanged Rust+ protobuf; every AppRequest still carries
             playerId + playerToken from the server pairing
```

Verified: one socket to `[EU] Facepunch Premium 1`, `getInfo` answered
`433/500 players`. That server refuses direct connections.

| Relay answer | Meaning | Bot state | Counts toward the gate |
|---|---|---|---|
| HTTP 401 | no / unreadable auth subprotocol (our bug) | `down` | yes |
| HTTP 403 | auth token rejected (junk or bad signature measured; expired assumed) | `relink_needed` | yes |
| HTTP 404 | relay does not know this server id (offline, or bad id) | ask BM, see section 5 | no |
| HTTP 429 | rate limited | `down`, 30 min backoff | yes, strictly |
| other 4xx | unexpected; treat as a protocol change | `down` | yes |
| 5xx / network | transient | `down`, backoff | no |
| open, then `getInfo` → `{"error":"not_found"}` | pairing token rejected | `pairing_rejected` (existing latch) | no |

**The auth token** is the Steam companion token the Link extension already
captures and the backend already stores as `RustPlusCredentials.rustplus_auth_token`.
Format: two segments, `base64url(json).signature`; json claims
`{steamId, iss, exp, version}`, `iss`/`exp` in epoch seconds, lifetime exactly 14
days. It is the ACCOUNT's token: it must belong to the Steam account in the bot's
`steam` field (the pairing's `playerId`).

**Refresh (measured):** `POST https://companion-rust.facepunch.com/api/push/register`
with `{AuthToken, DeviceId, PushKind: 3, PushToken}` answers
`200 {"token": "<new token>"}`, a new 14-day token issued now. Our
`fcm/fcmRegister.js` has always thrown that body away.

**History (measured):** `POST /api/history/read {AuthToken}` returns notifications
`[{notificationId, date, serverId, title, body, data (JSON string), channel}]`.

## 3. Guard rails (owner's requirements, 2026-11-07)

1. **At most 2 running bots per user.** `app.max-running-bots-per-user` default
   becomes **2** (was 4). Neither stack's `.env` overrides it.
2. **At most 2 relay sockets per Steam account** (`RELAY_MAX_SOCKETS_PER_ACCOUNT`,
   default 2), enforced in node-bot independent of (1). A bot over the cap does not
   dial; state `account_busy`. **Plus** `RELAY_MAX_CAMERA_SOCKETS_PER_ACCOUNT`
   (default 1) camera-page sockets, held beside that cap under the key
   `camera:<botId>` (docs/camera.md 4.3). Bots never count camera sockets and
   cameras never count bot sockets, so an account holds at most 2 bot + 1 camera
   sockets; with the owner's phone app that is 4, inside the 5 measured in
   section 10.
3. **Unchanged request rates.** Every poll interval stays what it was on direct.
   The relay changes the transport, nothing else.
4. **Never dial with a token we know is expired.** Decode `exp` locally; if it is
   less than 10 minutes away, the bot goes `relink_needed` without dialing. This is
   also what keeps the 10 users whose stored tokens expired weeks ago from tripping
   the gate on first deploy.
5. **Stack-wide relay dial budget**: at most `RELAY_MAX_DIALS_PER_MIN` (default 12)
   relay dials per minute across all bots; a dial over budget waits for the next tick.
6. **Per-bot relay backoff**: 15s, 30s, 60s, 2m, 5m, then 10m cap, with jitter. 429
   → 30 min for that bot (a re-arm keeps that floor). 401/403 → no redial until the
   bot gets a different token. **An open relay socket proves nothing**: the bot counts
   as connected at its first Rust+ response, and the backoff ladder resets only once
   the socket has answered AND stayed open 60s. A socket that closes before answering
   is a failed dial; a silent one is stalled out and redialed through the backoff
   (the 2026-11-07 review showed open-then-close relays would otherwise redial every
   5s). The `ws` constructor is patched to bail out on a cancelled instance, so a
   teardown during rustplus.js's async connect can never leave an untracked socket.
7. **Token refresh once per week**, see section 6.
8. **The dead switch (relay gate)**, section 4.

## 4. The relay gate (dead switch)

One gate per node-bot process, pure logic in `node-bot/rustplus/relayGate.js`.

**Trip conditions**, inside a sliding `RELAY_GATE_WINDOW_MS` (default 15 min):

- **429:** from **2 or more distinct bots** (any accounts), or
- **gate-counting refusals** (401, 403 sent with a token we believed valid, any
  other unexpected 4xx; section 2 table) from **3 or more distinct bots spanning 2
  or more distinct Steam accounts**.
- Refresh calls (section 6) count too, as pseudo-bot `refresh:<steamId>`; from the
  link flow only Facepunch 429s count (section 6b).
- Camera sessions count as pseudo-bot `camera:<botId>` with the bots' failure
  table (401/403/429/other 4xx count; 404/5xx/network/closed-early do not).
- `POST /relay/trip` (admin, manual) trips it immediately, for testing.

One user's expired or revoked token (at most 2 bots) never trips it alone; that
account just goes `relink_needed`.

**When tripped:**
- every camera session is closed (`relay_paused`);
- every relay socket is closed; no relay dial, no `push/register` refresh, no
  `history/read`: **zero requests to companion-rust.facepunch.com** until re-armed;
- relay bots go to state `relay_paused` (they stay "running" in the backend so a
  re-arm resumes them; direct-route bots are unaffected);
- node-bot persists the trip to the backend (`POST /system/relayGate/trip`) and the
  backend raises **CRITICAL `relay.gate-tripped`**, which pings
  `ALERT_WEBHOOK_PING_USER_IDS`;
- on node-bot boot the gate state is read from the backend first
  (`GET /system/relayGate`); if the backend cannot be read, the gate starts
  **closed** and retries the read every 30s.

**Re-arm is manual only:** admin panel → backend `POST /admin/relayGate/rearm` →
clears the Mongo state → node `POST /relay/rearm`. Nothing re-arms on a timer.

## 5. Routes and connection states

**Route choice per dial** (node-bot):
1. bot has `serverId` → **relay** (needs a non-expired token for `steam`, else
   `relink_needed`).
2. no `serverId`, has `ip`/`port` → **direct** (legacy bots, until re-paired). A
   direct dial that fails with `socket hang up`/`ECONNRESET` 3 times in a row means
   the server took the hotfix: state `repair_needed`, direct redials slow to one per
   30 min. TCP refused/timeout keeps the normal backoff and asks BM (below).
3. neither → never dials: node `/bots/start` answers 400 `Incomplete Json/Bot data:
   serverId or ip+port required`, and the backend's restore logs `restore of bot …
   failed` and leaves the document as it is (seen on the v0.11.0 prod release for the
   two address-less documents). The next pairing push for that server adopts it
   (section 9).

Relay sockets never use the egress proxy pool (`EGRESS_PROXIES`); they leave from
the host IP.

**Server status (the owner's original idea): BattleMetrics through the gateway.**
When a bot has been unable to connect for 60s with a non-auth cause (relay
404/5xx/network, direct refused/timeout), node-bot asks bm-gateway
`GET /v1/servers/{bmId}` (resolving `bmId` first via `/v1/servers/search` by ip,
then by stored server name, cached per bot). `attributes.status` `online` → keep
state `down` (we cannot reach a live server: real problem); anything else →
`server_offline`. At most one status read per bot per 5 min. Gateway down or no BM
match → `down` with `serverStatus: "unknown"`.

**Connection state**, one per bot, node-bot `rustplus/connState.js` (pure):

| state | meaning | user action |
|---|---|---|
| `connected` | socket up, last `getInfo` ok | none |
| `connecting` | first dial in flight, or down < 60s | none |
| `server_offline` | BM says the game server is not online | none |
| `relink_needed` | account token missing, expired, or 403 | link Rust+ again |
| `repair_needed` | no relay id (legacy bot on an updated server, or no address at all) | pair the server again in game |
| `pairing_rejected` | `getInfo` → `not_found` (existing latch) | pair the server again in game |
| `account_busy` | the Steam account already has 2 relay sockets (camera sockets are not counted) | stop another bot |
| `relay_paused` | the gate is tripped | none (operator) |
| `down` | anything else: unreachable while BM says online, 429, 5xx | none |

Shape, used in `/stats` (per bot `conn`), the dashboard snapshot (`connection`)
and `GET /bots/connections`:

```json
{ "state": "relink_needed", "route": "relay", "since": 1789000000000,
  "detail": "relay refused the account token (HTTP 403)",
  "serverStatus": "online" }
```

`detail` is operator English (logs/admin). The web never shows `detail` to users;
it maps `state` to its own copy.

## 6. Token refresh (weekly)

- Backend `@Scheduled` daily pass (`RUSTPLUS_TOKEN_REFRESH_ENABLED`, default true;
  `RUSTPLUS_TOKEN_REFRESH_DAYS`, default 7): for each credentials document whose token
  is **not expired** and whose last refresh (`authTokenRefreshedAt`, else the
  token's `iss`) is 7+ days old, call node `POST /user/refreshAuthToken`
  sequentially, 2s apart.
- Node checks: gate open; credentials' `device_id` equals its own `FCM_DEVICE_ID`
  (absent `device_id` means `rustplus-mono`); token not expired. Then it calls
  `push/register` with the stored expo token and returns `{token}`.
  - **The device check is load-bearing:** dev's Mongo holds copies of prod's
    credentials, and re-registering a prod expo token under dev's device id would
    make Facepunch deliver every push for that account twice to prod's listener.
    Node answers `409 {error:"device_mismatch"}` and the backend skips silently.
  - Facepunch 403/429 → counted by the gate; node answers 403/429. On 403 the
    backend marks the credentials `authTokenRejectedAt` (user must re-link); on 429
    it ends the pass and marks nothing (section 9b).
  - Gate closed → `503 {error:"gate_closed"}`, backend skips silently.
- On success the backend saves `rustplus_auth_token` + `authTokenRefreshedAt` and
  pushes the token to node `POST /user/authToken`.
- `/user/fcmRegister` (the link flow) now returns `device_id` in the blob and keeps
  the token Facepunch hands back from `push/register` (falls back to the captured
  one if the body has none).

## 6b. Other requests to Facepunch are budgeted too

- Linking (`POST /user/linkRustPlus`) is limited to 5 attempts per user per rolling
  hour in the backend (429 + `Retry-After`; in memory, resets on restart).
- **Linking requires the Rustbot account's verified Steam login, and the token must
  be for that same Steam account.** No Steam login → 409 before node is called;
  a captured token whose claim names another account (or is unreadable) → 409
  **before node is called**, because node's `push/register` would otherwise replace
  that account's real owner's push registration on this stack; the token Facepunch
  hands back is checked again after node returns (nothing saved on mismatch). `GET
  /user/rustplusLink` carries `reason`: `no_steam_login` | `steam_mismatch` |
  `rejected` | `expired` | null. (Prod 2026-11-07: 9 of 11 linked users match, 2
  password-era accounts have no Steam login.)
- node-bot caps `push/register` in two independent pools, **link 20/hour and refresh
  20/hour** stack-wide (`RELAY_MAX_PUSH_REGISTER_PER_HOUR` sets the per-pool value),
  so junk links can never starve the weekly refresh. Over a pool: `429
  {error:"budget"}` without calling Facepunch, no gate count.
- From the link flow **only a Facepunch 429 counts toward the gate** (pseudo-bot
  `link:<userId>`). A refused link token is that user's problem, and counting it let
  three junk link attempts trip the gate for everyone. Only errors thrown by the
  actual `push/register` call (tagged `err.facepunch`) can count; Firebase, GCM and
  Expo errors never do.
- The weekly refresh touches only credentials whose `device_id` is **present** and
  equals this stack's. Documents created before 2026-11-07 have none (and legacy
  config.json uploads were registered under DeviceId `rustplus.js`), so they are never
  refreshed: those users link once after the release.
- Only link-flow tokens (Facepunch validated them in `push/register`) and refresh
  results are ever pushed to node. Uploaded config.json credentials are marked
  `device_id = uploaded-config` and never used for the relay.
- A relay 403 is reported to the backend only after `RELAY_GATE_WINDOW_MS` has passed
  without a trip; a trip drops queued reports, so a relay-wide block never tells users
  to link again over our problem.

## 7. Interfaces (exact)

### node-bot → backend
- `POST /bots/newFromFCM?userId=` body `{ip?, port?, steam, token, serverId?, name?}`.
  At least `serverId` or `ip`+`port`.
- `GET /bots/getIdByServerAndUserId?userId=&serverId=&serverIp=&serverPort=`, each
  of `serverId`/`serverIp` optional but not both absent. Match order: `serverId`,
  then ip(+port).
- `GET /system/relayGate` → `{tripped, reason, since, events}`;
  `POST /system/relayGate/trip` body `{reason, events}`. Service-account only.
- `POST /system/authTokenRejected` body `{steamId, iss, status}` → `200 {marked}`
  (section 9b). Service-account only.

### backend → node-bot
- `POST /bots/start` body = the bot document as today **plus** `serverId`, `name`
  and a transient `authToken`: **only the bot owner's own credentials** (`credId`),
  and only when ALL hold: the credentials were registered under this stack's device
  id (`app.fcm-device-id` = `FCM_DEVICE_ID`; absent `device_id` means
  `rustplus-mono`) and are not an upload (`device_id = uploaded-config`); the
  token's `steamId` claim equals the owner's OpenID-verified Steam id AND the bot's
  `steam`; unexpired; not refused. Otherwise null. There is deliberately no fallback
  to shared users' or anyone else's credentials: the claim is unsigned, and the
  independent review (2026-11-07) showed a forged upload could otherwise steer node
  into dialing with another user's real token. `ip`/`port` may be null when
  `serverId` is set.
- **Tokens are per bot, never per Steam account.** `/bots/start` `authToken`: a
  string means this bot uses it; explicit `null` means this bot has no usable token
  (`relink_needed`), touching no other bot; the key **absent** (the backend's lookup
  threw) keeps the running instance's current token. node-bot keeps only refusal marks
  keyed `(steamId, iss)`, so a refused token is never dialed by any bot.
- `POST /user/authToken` body `{token, botIds}` after a link or a refresh: `botIds` =
  the user's own running bots whose `steam` equals the token's steamId (which equals
  the user's verified Steam id). Node applies it only to those bots and only where
  `playerId` matches; answers `{ok, steamId, applied, skipped}`. No call when the list
  is empty.
- `POST /user/refreshAuthToken` body `{authToken, expoPushToken, deviceId}` →
  `200 {token}` | `403` | `409 device_mismatch` | `429` | `503 gate_closed`.
- `GET /bots/connections` → `{ "<botId>": <conn shape> }` for every running bot.
- `GET /relay/gate` → gate snapshot; `POST /relay/rearm`; `POST /relay/trip {reason}`.
- `GET /stats` gains per-bot `route`, `serverId`, `conn` and top-level `relayGate`
  (its `sockets` carry `maxCameraPerAccount`, and `perAccount` lists
  `camera:<botId>` holders) and `camera` `{sessions, viewers, tickets, bots}`.

### backend → web
- `GET /bots/connections` → node's map filtered to the caller's accessible bots.
- `GET /user/rustplusLink` →
  `{linked, steamId, issuedAt, expiresAt, refreshedAt, rejected}` (epoch ms; `rejected`
  true when `authTokenRejectedAt` is set and no newer link exists).
- `GET /admin/relayGate`, `POST /admin/relayGate/rearm`, `POST /admin/relayGate/trip`
  (admin authority).
- The per-server dashboard snapshot gains `connection` (node passes it through; the
  backend's `DashboardStreamService` forwards unknown fields untouched).

## 8. Data model (backend)

- `RustPlusBot.serverId` (String, sparse index; NOT `@JsonIgnore`, it rides
  `/bots/start`). `ip`/`port` may be null when `serverId` is set.
- Index `owner_ip_port_unique` gains a partial filter (only documents where `ip` and
  `port` are strings); new partial unique index `owner_serverId_unique` on
  `(ownerId, serverId)` where `serverId` is a string.
- `RustPlusCredentials`: `device_id` (String), `authTokenRefreshedAt` (Long),
  `authTokenRejectedAt` (Long).
- Mongo `system_state` document `_id: "relayGate"`: `{tripped, reason, since, events}`.

## 9. Pairing push handling

- Server pairing: pass `serverId = body.id`, `name = body.name` to the backend,
  with `ip`/`port` when present (absent fields are omitted; the backend also treats
  blank, `"undefined"` and `"null"` as absent). Backend match order for the owner:
  1. `serverId`;
  2. `ip`+`port`;
  3. exact `name`, only when the push has no ip, and only against bots that have no
     `serverId` yet (a bot with a different id is a different server sharing the
     name). This is how a legacy bot learns its relay id;
  4. a bot with no address and no id at all is adopted: that cleans up the broken
     documents the old code saved for ip-less pushes on 2026-11-06 (prod holds two,
     both `running:true`, each taking a running slot).

  Match → refresh `steam`/`token`, set `serverId`, start it (a re-pair of a stopped
  bot starts it, as before; team rule and eviction apply). No match → create.
- `newFromFCM` answers: 200 created/refreshed, 400 neither `serverId` nor ip+port,
  403 not the service account, 404 unknown user, 409 at the bot limit, 502 saved but
  node refused the start.
- Pairing serialisation is per owner now (one server can arrive under different
  identity combinations, so a per-server lock key cannot be relied on).
- `POST /bots/new` (no UI caller) requires an address and requires `steam` to be the
  caller's own Steam account: the token lookup falls back to any user's credentials,
  so a hand-made bot naming someone else's Steam id would otherwise dial the relay on
  their token.
- Entity pairings and smart alarms route by `serverId` when the push has one.

## 9b. Refused tokens are remembered

A relay 403 is a fact about one token. node-bot reports it once per
`(steamId, iss)`: `POST /system/authTokenRejected {steamId, iss, status}` (service
account; `iss` in epoch seconds). The backend marks `authTokenRejectedAt` only on the
credentials whose stored token has exactly that steamId and iss, so a stale report
can never mark a newer link. From then on `/bots/start` sends `authToken: null` for
that account (only unexpired, unrefused tokens are ever sent), node maps null to
`relink_needed` without dialing, and the user sees "link again". Without this, every
node restart would dial each refused token once more, and three of them across two
accounts would trip the gate on boot.

The weekly refresh marks a token refused only on 403. A 429 ends the pass and
marks nothing: one rate limit must not force a user to link again.

## 10. Measured limits, and what is still open

Measured 2026-11-07 00:10-00:24Z from the VPS, owner's account only, one server
([EU] Facepunch Premium 1), 14 socket opens, read-only requests:

- **Concurrency:** 2, 3 and 5 parallel sockets on one account, each held 60s with
  `getTime` every 10s: every upgrade 101 in ~450-510ms, every request answered,
  p50 250-316ms, no errors, no closes. Nothing degraded up to 5.
  `RELAY_MAX_SOCKETS_PER_ACCOUNT` stays **2** (the owner's phone app also holds one);
  do not raise past 4 without a longer measurement.
- **Sustained rate:** one socket, `getTeamInfo` every 1.5s for 180s (the bot's
  real poll): 119 answers, 0 errors, p50 256ms, p95 449ms, max 1554ms. Same rates as
  direct are fine.
- **Refresh:** `push/register` returned a new token (same steamId, iss now, exp +14d);
  the new token opened a socket and answered `getInfo` at once, and the original
  token still worked 30s later.
- **Idle:** a socket with no requests for 180s stayed open and answered afterwards.
  The relay sent **zero websocket pings** on any socket, so the half-open stall
  guard stays relevant on the relay route.
- **History:** notifications carry `notificationId, date, serverId, title, body,
  data, channel`; a server pairing's `data` keys are
  `desc, id, img, logo, name, playerId, playerToken, type, url` (no ip/port).

Still open:

- More than 5 sockets per account, sockets to several servers on one account,
  hours-long holds; where Facepunch's per-account limit actually is.
- Whether the old token keeps working until its own `exp` after a refresh.
- What the relay answers while the game server is restarting.
- Entity pairing and alarm push shapes from an updated server (needs a device paired
  in game).
