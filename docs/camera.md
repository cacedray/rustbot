# Camera: the 3D view of what a team's cameras and drones have seen

**Status 2026-12-11: on prod since v0.12.0.** This file is the contract
the node-bot, backend and web parts are built against. If code and this file
disagree, one of them is a bug.

What it is: a page per bot (`/servers/:botId/camera`). A Rust+ camera or drone is
watched through Facepunch's relay; the game sends the list of objects the camera
can see (Rust+ camera protocol v2, Premium only), and the browser draws them with
the models Facepunch publishes for its own phone app. Everything a camera has seen
is remembered per map area, so the page is also a map of scouted places that can be
revisited in a free camera without any live connection.

Measured facts about the protocol and the asset store are in the
`project-rustplus-cameras` memory. The ones this design leans on:

- Camera v2 is granted only when the requesting account has Rust+ Premium
  (`PremiumSubscription.IsSubscribed`, server side). Without it the game grants
  v1: rays only, no object list, nothing for this page to draw.
- A camera can only be watched while the account's character is **logged out** of
  the game server (`player_online`), and exists (`no_player` once it is killed).
- One camera per connection (`cameraUnsubscribe` carries no id).
- Models, textures, animation clips and the map file are public on
  `files.facepunch.com` with `Access-Control-Allow-Origin: *`. Owner decision
  2026-12-11: the browser loads them **straight from Facepunch**; our servers never
  proxy or store them.

---

## 1. Who does what

| Part | Does | Does not |
|---|---|---|
| **web** | The page, the three.js engine (`web/src/camera/engine/`), downloading and reading the map file in a worker, loading models from Facepunch, the free camera, the overview map of scouted areas | talk to Rust+ |
| **java-backend** | One endpoint: decide whether this user may use this bot's camera, and ask node-bot for a ticket | carry any camera data |
| **node-bot** | `node-bot/camera/`: the relay socket of a live session, the camera protocol, turning and scanning, the store of what was seen, the websocket the browser talks to | touch `RustPlusBot` or its socket |

The live stream is ~10 object-list messages a second plus tree cells. The
dashboard's channel (backend polls node every 2s, text frames) cannot carry that,
so the browser holds **its own websocket to node-bot**, opened with a one-time
ticket.

```
browser --POST /api/bots/camera/ticket?botId--> backend --POST /camera/ticket (X-Bot-Key)--> node-bot
browser <------------------------ {ticket} ---------------------------------------------------
browser ==== wss /camws?ticket=... (nginx -> node-bot:2267/camera/stream) ====> node-bot
```

## 2. Access

Owner decision 2026-12-11: **everyone who can open the bot's dashboard has full
control** (connect, turn, fly, scan, forget). That is the existing rule
`RustPlusBot.hasAccess(userId)` or admin, the one `hasBotAccessNew` applies.

A live session always runs on the **bot owner's** Rust+ identity, exactly the one a
bot start uses: `steam` + `token` from the bot document and the account token
`RustPlusTokens.tokenFor(bot)` (owner's own credentials, device-matched, unexpired,
not refused; docs/rustplus-relay.md section 7). No token: the page can still show
the stored map, and says the owner has to link Rust+ again.

Using another team member's Premium account is not built. The seam for it is the
ticket: it carries the identity the session dials with.

## 3. backend

`POST /bots/camera/ticket?botId=` (authenticated, `hasBotAccessNew`):

- 403 for no access and for an unknown bot alike, as every dashboard endpoint
  answers.
- Calls node `POST /camera/ticket` with
  `{botId, user, serverId, steam, token, name, authToken}` (`user` = the caller's
  username, for the viewer list and logs; the rest come out of the same
  `startPayload` a bot start sends, so the two cannot drift). `authToken` is an
  explicit null when `tokenFor` has none **or its lookup failed**: unlike a bot
  start there is no running instance whose token could be kept.
- Answers node's body: `200 {ticket, expiresInMs}`. Any node failure: 502
  `{"error":"node-bot unreachable"}`.
- A legacy bot without a relay `serverId` sends `serverId: null`; node answers the
  viewer `repair_needed` and never dials (the camera only exists on the relay).

Nothing is stored in Mongo.

## 4. node-bot

### 4.1 REST (control key, like every other route)

`POST /camera/ticket` body as above → `200 {ticket, expiresInMs}`. A ticket is 32
random bytes (base64url), single use, valid 60s, bound to `botId` and `user`. It
keeps the identity server-side; the browser never sees a token.

`GET /camera/stats` → sessions, viewers, store size per bot (for `/stats`).

### 4.2 Websocket `GET /camera/stream?ticket=`

Its own port (`CAMERA_STREAM_PORT`, default 2267), path exactly `/camera/stream`;
anything else on that port is 404. It is NOT on the REST port: an `upgrade`
listener there receives every request that carries an `Upgrade` header, and the
backend's HTTP client offers `Upgrade: h2c` on plain calls, so the first build
answered 404 to every backend request (found on dev 2026-12-11, pinned by
`cameraRoutes.test.js`). Bad, used or expired ticket: HTTP 401, no upgrade. Text frames,
JSON, one object per frame, discriminated by `t`. Incoming frames over 16 KB are a
protocol error (close 1009). A client that falls 4 MB behind is dropped.

**Server → browser**

| `t` | Body | When |
|---|---|---|
| `hello` | `{botId, user, canControl: true}` | once, first |
| `index` | the store index (4.4) or `{world: null}` when nothing was ever seen | after hello, and after a forget |
| `state` | `{status, error?, cameraId?, controlFlags, version, viewers: [names in the live session], scan?: {step, total}, log: [last 20 lines], watching?}` | on every change, to everyone on the page. Someone who has not joined a session that is live for others gets `status: "idle"` with `watching: {cameraId, viewers}` instead; a viewer always gets one right after `index` |
| `info` | `{width, height, nearPlane, farPlane, controlFlags, version}` | after each subscribe |
| `world` | `{levelUrl, mapImageUrl, size, buildDate, branch, wipe}` | when a live session has read it |
| `view` | `{fov, pos:[x,y,z], rot:[x,y,z] radians, hour, time, all, ents:[…], removed:[ids]}` | each camera view. `time` is the game's clock in seconds (movement between updates is timed with it), `hour` the hour of day, `all` true when `ents` is everything in view (the catch-up a joining viewer gets) |
| `trees` | `{meta:{cellSize, gridSize, radius}, cells:[{index, version, prefabIds, trees(base64, 9 bytes each)}], dropped:[…]}` | as the game sends them |
| `rays` | `{n, o, d(base64)}` | each ray packet, only if the viewer asked (`rays: true` in `connect`) |
| `body` | `{x, y: null, z, alive, online}`, or a bare `{t:"body"}` for none | every 10s while live. node has no terrain, so the browser supplies the height |
| `cells` | `{cells:[{id, ents:[…], trees?:{…}, seenAt}]}` | answer to `cells` |
| `changed` | `{cells:{id:{n, seenAt} or null}, cameras:[…]}` | index delta, at most every 5s while live. null = the cell was dropped by the size cap; `cameras` is the full list when one changed, else empty |
| `error` | `{code, message}` | a refused request |

`view`, `info`, `world`, `body` and `trees` go only to viewers in the live session,
`rays` only to those who asked.

`status`: `idle` | `connecting` | `subscribed` | `error` (the offline dev server
also says `simulated` for its practice drone). `error` codes from the
game pass through (`player_online`, `not_found`, `access_denied`, `no_player`,
`update_app`, `not_enabled`, `banned`, `invalid_id`), plus ours: `no_token`
(owner must link Rust+), `repair_needed` (the bot has no relay id: pair the server
again in game), `no_premium` (granted version 1), `relay_paused` (gate
tripped), `account_busy`, `relay_refused` (401/403 from the relay), `relay_down`,
`character_died` (`no_player` while the team list says not alive), `out_of_range`
(drone `not_found` more than 500 m from the character, measured flat). A refused
request answers `error` with `not_subscribed`, `not_turning` (scan on a drone or a
fixed camera), `scanning` or `bad_request`.

An entity (`ents[]`) is what the game's `VisibleEntity` carries, flat:
`{id, prefab, p:[x,y,z], r:[x,y,z] degrees, scale, flags, grade, skin, ms, variant,
name?, health, pivots?, values?, lastEvent?, eventCount?, player?: true, pl?: {…}}`.
Coordinates are the game's (x east, y up, z north).

**Browser → server**

| `t` | Body | Effect |
|---|---|---|
| `connect` | `{cameraId, rays?: bool}` | start or join the live session on that camera. A session on another camera is switched. |
| `disconnect` | | this viewer leaves the live session. The last one pressing it ends the camera at once (that is how the owner frees it before logging in); a page that just went away gets a 15s grace |
| `input` | `{b, x, y}` | buttons + mouse delta, forwarded as `cameraInput`. Ignored while not subscribed or scanning. Values are clamped to ±100; at most 25 a second, and a release (all zero) always goes through. |
| `scan` | | sweep a turning camera once (never a drone) |
| `cells` | `{ids:[…]}` (max 64 per frame) | read stored cells |
| `forget` | `{ids:[…]}` or `{all: true}` | delete stored cells |
| `ping` | | `pong` |

### 4.3 The live session (`CameraSession`)

One per bot, shared by all its viewers. Its own relay socket
(`wss://companion-rust.facepunch.com/socket/{serverId}`, same subprotocols as a
bot), its own minimal protobuf reader/writer (`cameraProto.js`): the library's
proto knows neither the v2 fields nor the view message and mis-reads ray packets.

Relay guard rails (docs/rustplus-relay.md) all apply:

- gate tripped → never dials (`relay_paused`); a trip closes live sessions.
- token missing, expired within 10 min, or carrying a refusal mark → `no_token`,
  no dial.
- counts as a relay dial against the 12/min budget.
- **account sockets:** a camera session is one socket beyond the bots' cap:
  `RELAY_MAX_CAMERA_SOCKETS_PER_ACCOUNT` (default 1), so an account holds at most
  2 bot sockets + 1 camera socket (measured fine up to 5 parallel). Claimed under
  the key `camera:<botId>`.
- dial failures are recorded on the gate with the bot's failure table
  (401/403/429/other 4xx count; 404/5xx/network do not), as pseudo-bot
  `camera:<botId>`.
- no automatic redial loop: a lost live session is retried at most 3 times, 3s
  apart, and only if it had been subscribed; otherwise it reports the error and
  waits for a person to press Connect.

Sequence: dial → `getInfo` (reads `levelUrl`, map size, build date, branch; the
first answer is also the proof the pairing works) → `cameraSubscribe{cameraId,
version: 2, skipRays: !anyViewerWantsRays}` → resubscribe every 10s →
`getTeamInfo` every 10s for the character's position → `cameraInput` on demand →
`cameraUnsubscribe` and close when the last viewer has been gone 15s.

Granted version 1 → `no_premium`, session closed (nothing to draw).

Rust+ cost: subscribe and team info are 1 token each per 10s, input 0.01 each.

### 4.4 The store (`cameraStore.js`, files)

`CAMERA_DATA_DIR` (compose: the `camera_data` volume at `/var/lib/camera`).
Unset: nothing is remembered between restarts. Files, not Mongo: written far more
than read, disposable (a wipe empties it), re-creatable by scanning again, and
large for a document store.

```
<dir>/<botId>/index.json
<dir>/<botId>/cells/<id>.json
```

- **Cell** = the game's own tree-cell grid: 100 m squares,
  `id = floor((x + size/2) / 100) + gridSize * floor((z + size/2) / 100)`,
  `gridSize = ceil(size / 100)`.
- A cell file: `{id, seenAt, ents:[…], trees?: {version, prefabIds, trees}}`.
  Entities are stored as the game sent them minus `id`, keyed inside the cell by
  `prefab@x,y,z` rounded to 0.1 m (ids change between sessions; the same object
  seen again replaces itself).
- **Never stored:** players (`player: true`). The page shows them live only.
- **Index:** `{wipe, world:{levelUrl, mapImageUrl, size, buildDate, branch}, cells:{id:{n,
  seenAt}}, cameras:[{id, pos:[x,y,z], kind:"turn"|"drone"|"fixed", lastUsed}],
  bytes}`.
- **Wipe:** `wipe` = the map file name from `levelUrl`. A live session that reads
  a different one deletes the bot's whole store first.
- **Limits:** 64 MB per bot (oldest cells dropped first), 5000 entities per cell.
  Writes are debounced: a dirty cell is written at most every 5s, and on session
  end.

A camera's view only lists what its rays hit, and drops things about 2.5s after
they leave sight. The store ignores removals; that is the point of it. Something
destroyed since it was last seen stays until its cell is forgotten or seen again
and found empty... (not solved: there is no "this cell is now empty" signal).

## 5. web

- Route `/servers/:botId/camera`, protected like the dashboard, lazy-loaded so
  three.js is not in the main bundle. A "Camera" link in the top bar of the server
  dashboard, beside the server name, leads to it.
- `web/src/camera/engine/` is plain JavaScript (ported from the working spike);
  the page talks to it through `createViewer(host)`.
- The overview map (the same map image and transform as the dashboard) marks the
  cells that hold data and the known cameras. While the bot is not running there
  is no dashboard map to borrow, so the overview falls back to `mapImageUrl`
  (`AppInfo` field 18): the same 3250 px picture for a 4500 map, measured
  2026-12-11, so the ocean margin is `(imageWidth - size/2) / 2`. Clicking a marked area puts the free
  camera above it and loads the cells around it.
- Cells are loaded within 250 m of the view and dropped beyond 400 m.
- **Nothing the camera has seen leaves the picture because it looked away.** The
  game takes an object off its list about 2.5 s after it leaves sight, and the
  engine drops what the game drops. `cellPager.ts` therefore puts every such
  object straight back as a kept copy (drawn like a stored one, owned by its
  100 m cell), and does the same for everything still listed when a session
  ends. A copy is removed while the camera lists the object again, matched by
  the store's own key, and a stored cell arriving later skips what is live or
  kept. Before 2026-12-11 the page relied on the stored cell alone and then
  refused it as "already seen live": a turned camera forgot what was behind it.
- "Forget" deletes the stored cells within a fixed 400 m of the view, never the
  whole map (the wire still accepts `all`, no button sends it).
- The picture carries only the status pill, who is watching, and messages. The
  key help and the flight numbers are a bar under it. In free cam the pill says
  FREE CAM, not LIVE: the view is then not what the camera sees.
- Water: the sea is one plane at zero. Rivers and lakes come from the map
  file's `water` layer (same grid and encoding as the heights, 0 = none, the
  sea is not in it; it reaches a hair past each bank): `waterMesh.js` builds
  their surface per ground ring in the map worker. Until 2026-12-11 the layer
  was read and never drawn, so every river was a dry bed.
- Layered surfaces: Facepunch's models carry their own glTF material
  extensions. For `RUST_blend_layers` (monument ground, ice lakes, roofs) the
  mesh's vertex colours are the WEIGHTS of several texture layers, not a
  colour; drawn plainly they show as red, green and blue blotches.
  `engine/layers.js` ports the blend, the snow `RUST_particle_layer` and the
  vertex and mask modes of `RUST_terrain_layer` (fading a model into the
  ground; `engine/ground.js` supplies the ground's colour and copies
  `terrain.js`'s palette and tiling, so the two must change together) from
  Facepunch's own viewer. Also ported: terrain layer `auto` mode (ground on top of
  boulders), `RUST_cliff` (rock formations have no base map: a tiling rock
  texture plus a per-model data texture) and the `RUST_biome_layer` tint.
  Not ported: `RUST_detail_layers` (rocks seen close are flatter than in the
  game), pattern layers, `RUST_premultiplied` (clear glass panes draw dark).
- Frame cost over monuments (measured 2026-12-11, `engine/batches.js`,
  `engine/scene.js`). Two things cost more than drawing the models, and both
  are now done only when needed instead of every frame:
  - three's `BatchedMesh` picks the copies in view on every draw (a pass over
    every copy plus a texture upload, per batch; a monument has about 360
    batches in view). The pick is now made against a view 50 degrees taller
    than the real one and kept until the view has turned 15 degrees, moved
    30 m, or 100 ms have passed while it moves.
  - The sun's shadow pass drew every model in the shadow box again each frame.
    It now runs only when the box steps (128 texels) or `ctx.invalidate()`
    says the scene changed; a view that only moves calls `ctx.redraw()`.
    Kept shadows were compared with fresh ones after flights: identical.
  With both, a steady view over the trainyard or the outpost costs what an
  empty stretch of coast costs. Still open: a first pass over a monument
  uploads about 1 GB of vertex data because a batch that outgrows its buffers
  is copied into bigger ones (`setGeometrySize`), and at speed about 1,500
  level-of-detail swaps a second each touch a batch.
- The bar under the picture ends in a readout: frames a second, the longest
  frame of the last second, models still being fetched.
- A browser drawing without the graphics card (software WebGL) gets a warning
  above the picture with where to switch hardware acceleration on.

### CSP

The page needs three additions to the site's policy (`web/nginx.conf.template`):

- `connect-src … https://files.facepunch.com` (models, textures, map file)
- `script-src 'self' 'wasm-unsafe-eval'` (the texture and mesh decoders are
  WebAssembly; this allows compiling WebAssembly, not `eval`)
- `worker-src 'self' blob:` (three's texture transcoder starts its worker from a
  blob)

nginx gains `location = /camws` → `http://${BOT_HOST}:2267/camera/stream`
(websocket upgrade, 1h timeouts), and the web container gets `BOT_HOST`.

## 6. Environment

| Variable | Where | Default | Meaning |
|---|---|---|---|
| `CAMERA_DATA_DIR` | node-bot | unset | store directory; unset = memory only |
| `CAMERA_MAX_MB_PER_BOT` | node-bot | 64 | store cap per bot |
| `CAMERA_STREAM_PORT` | node-bot | 2267 | the websocket's own port (nginx's `/camws` points at it) |
| `RELAY_MAX_CAMERA_SOCKETS_PER_ACCOUNT` | node-bot | 1 | camera sockets beside the bot cap (junk or 0 reads as 1) |
| `BOT_HOST` | web (nginx) | — | node-bot's container name, for `/camws` |

## 7. What is not built, and known gaps

- Another team member's Premium account as the session identity.
- Telling "destroyed" from "not looked at lately".
- Storing players. Deliberately never.
- A live session survives neither a node-bot restart nor the relay gate.
