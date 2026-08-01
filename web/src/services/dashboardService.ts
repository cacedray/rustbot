import { TOKEN } from "../types";
import { noteAuthResponse } from "./session";

// Same helper, and the same reason, as botservices.ts: an id goes into a
// query string, and a value that is not encoded is a value that can end the
// parameter and start another one. Ids are server-minted ObjectIds today,
// which is a property of the current data rather than of this code.
const enc = (value: string) => encodeURIComponent(value ?? "");

// Live-dashboard API (backend /bots/dashboard/**, owner/shared/admin gated).
// Only the map data lives here — the per-tick snapshot arrives over the /ws
// channel (see backendConnection/websocket.ts subscribeDashboard), never REST.
//
// All timestamps are epoch ms or null ("never"). Durations should be rendered
// against snapshot.now (both clocks are server-side), NOT Date.now().

const apiURL = "/api";

const authedFetch = (path: string, token: TOKEN, init: RequestInit = {}) =>
  fetch(`${apiURL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token ?? ""}`,
      ...init.headers,
    },
  }).then(noteAuthResponse);

export interface DashboardTeamMember {
  steamId: string;
  name: string;
  x: number;
  y: number;
  isOnline: boolean;
  isAlive: boolean;
  spawnTime: number | null;
  deathTime: number | null;
  onlineSince: number | null;
  lastMovedAt: number | null;
  // Last poll that saw them online (persisted bot-side, so it survives
  // restarts). null = never observed online; optional: older node-bots
  // simply don't send it.
  lastOnlineAt?: number | null;
  isAfk: boolean;
}

export interface DashboardTeam {
  leaderSteamId: string | null;
  members: DashboardTeamMember[];
}

export interface EventTrack {
  active: { x: number; y: number } | null;
  lastSpawn: number | null;
  lastGone: number | null;
}

// Where a shot-down heli fell. Rust drops its marker the instant it dies, so
// this is the only record of the spot — null after a plain off-map despawn
// (nothing crashed) and after a wipe.
export interface CrashSite {
  x: number;
  y: number;
  at: number;
}

export interface DashboardEvents {
  heli: EventTrack & { crash: CrashSite | null };
  cargo: EventTrack;
  largeOil: { lastCalled: number | null };
  smallOil: { lastCalled: number | null };
  deepsea: { open: boolean; marker: { x: number; y: number } | null };
}

// Number of currently-active events, for the events panel-head meta.
export const activeEventCount = (events: DashboardEvents | null): number =>
  !events
    ? 0
    : [events.heli.active, events.cargo.active, events.deepsea.open].filter(Boolean).length;

export interface DashboardVendy {
  id: number;
  x: number;
  y: number;
  name: string | null;
  outOfStock: boolean;
}

// One sell order of a vending machine — fetched on demand when its map marker
// is clicked (sellOrders are stripped from the 2s snapshot for payload size).
// Names are resolved node-side from the item tables.
export interface VendySellOrder {
  itemId: number;
  itemName: string;
  quantity: number;
  currencyId: number;
  currencyName: string;
  costPerItem: number;
  amountInStock: number;
  itemIsBlueprint: boolean;
  currencyIsBlueprint: boolean;
}

export interface VendyDetail {
  id: number;
  x: number;
  y: number;
  name: string | null;
  outOfStock: boolean;
  sellOrders: VendySellOrder[];
}

export interface DashboardServerInfo {
  name: string | null;
  mapSize: number | null;
  wipeTime: number | null;
  players: number;
  maxPlayers: number;
  queuedPlayers: number;
}

// Map groups (dashboard "add group"): grid-cell-named markers with BM-tracked
// members. Online flags ride the node's roster poll (~2min lag), refreshed
// with every snapshot push.
export interface DashboardGroupMember {
  bmId: string;
  name: string;
  online: boolean;
}

export interface DashboardGroup {
  name: string;
  x: number;
  y: number;
  members: DashboardGroupMember[];
  lastSeen: number | null; // newest sighting across members; null = never caught online
}

// Individually !track'd players — no map position, just who and whether
// they're on. Rendered beneath the teams in the tracked panel; online/lastSeen
// ride the same roster poll as the groups'.
export interface DashboardTrackedPlayer {
  bmId: string;
  name: string; // freshest roster name
  trackedName: string; // the label typed at !track time ("" when unknown)
  online: boolean;
  lastSeen: number | null; // null = not caught online since the bot started
}

// The answer of an add-member attempt. Name adds are ONLINE-only (exact
// roster hit); offline players are added by BM id. added/exists carry the
// member; candidates is a pick list of same-named ONLINE players (picking
// re-submits the id); the rest are error lines.
export interface AddMemberResult {
  status:
    | "added"
    | "exists"
    | "candidates"
    | "not-online"
    | "not-found"
    | "failed"
    | "blocked"
    | "no-bm-server"
    | "no-group"
    | "group-full";
  member?: DashboardGroupMember;
  candidates?: { id: string; name: string }[];
  detail?: string;
  // Present on "group-full": the per-group member ceiling that was hit.
  limit?: number;
}

// In-game clock cache (node-bot refreshes it every ~60s while watched). The
// client extrapolates between pushes: elapsed = snapshot.now - fetchedAt
// (both node-side clocks — immune to client skew).
// The clock's speed swings ~10x over an in-game day (measured: ~6.6 real
// minutes per in-game hour at midday, ~0.67 at night), and nothing in Rust's
// AppTime describes that shape — the bot learns it from its own getTime
// samples. So the node side ships the ANSWERS and this page just renders them;
// minPerGameHour / nextEvent are absent only on a bot that predates the
// learning, where the old (uniform, wrong) math is the fallback.
export interface GameTimeInfo {
  time: number; // in-game hour [0, 24)
  sunrise: number;
  sunset: number;
  dayLengthMinutes: number; // real minutes of DAYLIGHT (not of the 24h cycle)
  timeScale?: number; // server's manual time multiplier; 1 in practice
  minPerGameHour?: number; // learned rate at `time` — runs the clock between refreshes
  nextEvent?: {
    kind: "sunrise" | "sunset";
    at: number; // in-game hour it lands on
    minutes: number; // REAL minutes away, as of fetchedAt
    learned: number; // 0..1 — how much of the span the curve actually knows
  };
  fetchedAt: number;
}

export interface DashboardSwitch {
  id: string;
  name: string;
  value: boolean | null; // null = entity didn't answer the last scan
}

// A device group (!newgroup/!gadd). The group owns its on/off state — members
// are SET to it, never polled for it — so `on` is the group's own switch.
export interface DashboardDeviceGroup {
  name: string;
  on: boolean;
  members: string[]; // entity ids; a device belongs to exactly one group
}

export interface DashboardTc {
  id: string;
  name: string;
  expiresAt: number | null; // null = upkeep ran out, the base is decaying
  materials: { wood: number; stone: number; frags: number; hqm: number };
  slots: { used: number; capacity: number } | null; // null = payload had no capacity
}

// One transcript row riding the /ws envelope (backend chat_logs; the raw
// stream ObjectMapper serializes Date as epoch ms, unlike the admin REST API).
export interface DashboardChatRow {
  id: string;
  kind: "player" | "bot" | "discord" | "system" | "web";
  sender: string | null;
  steamId: string | null;
  message: string;
  createdAt: number;
}

// The game server refuses this bot's Rust+ pairing. Present (non-null) only
// when that has been confirmed twice in a row, so it is never a transient blip.
//
// This is the one bot failure the user can fix, and the only fix is re-pairing
// the server in the Rust+ mobile app, so it gets its own banner rather than
// being folded into the generic "no data yet" state. `detail` is written
// node-side and rendered as-is.
export interface DashboardPairing {
  ok: false;
  error: string | null; // the raw Rust+ error ("not_found", "banned")
  since: number | null; // when it latched
  detail: string; // the user-facing sentence
}

// One /ws push frame's payload (node-bot gm/dashboardSnapshot.js). Sub-fields
// are null while the bot's polls haven't landed yet (first ~2s, or mid-wipe).
export interface DashboardSnapshot {
  now: number;
  // Optional: a node-bot from before this field simply doesn't send it.
  pairing?: DashboardPairing | null;
  server: DashboardServerInfo | null;
  mapVersion: string | null;
  team: DashboardTeam | null;
  events: DashboardEvents | null;
  vendys: DashboardVendy[];
  groups: DashboardGroup[];
  // Optional: a node-bot from before this field simply doesn't send it.
  trackedPlayers?: DashboardTrackedPlayer[];
  time: GameTimeInfo | null;
  switches: DashboardSwitch[] | null; // null = no device scan yet
  deviceGroups: DashboardDeviceGroup[] | null; // null = group cache not filled yet
  tcs: DashboardTc[] | null;
}

export interface MapMonument {
  token: string;
  x: number;
  y: number;
}

export interface MapMeta {
  mapVersion: string;
  mapSize: number;
  imageWidth: number;
  imageHeight: number;
  oceanMargin: number;
  background: string | null;
  monuments: MapMonument[];
}

// null while the bot hasn't fetched the map yet (just started / just wiped) —
// callers retry.
export const getMapMeta = async (botId: string, token: TOKEN): Promise<MapMeta | null> => {
  try {
    const res = await authedFetch(`/bots/dashboard/mapMeta?botId=${enc(botId)}`, token);
    if (!res.ok) return null;
    return (await res.json()) as MapMeta | null;
  } catch (err) {
    console.error("GET mapMeta failed:", err);
    return null;
  }
};

// One vendy's sell orders. "gone" = 404: the marker id vanished (server
// restart re-keys entity ids) — the panel shows "listing unavailable".
export const getVendyDetail = async (
  botId: string,
  markerId: number,
  token: TOKEN,
): Promise<VendyDetail | "gone" | null> => {
  try {
    const res = await authedFetch(
      `/bots/dashboard/vendyDetail?botId=${enc(botId)}&markerId=${markerId}`,
      token,
    );
    if (res.status === 404) return "gone";
    if (!res.ok) return null;
    return (await res.json()) as VendyDetail;
  } catch (err) {
    console.error("GET vendyDetail failed:", err);
    return null;
  }
};

// Smart-switch toggle: optimistic UI on the caller side; the node updates its
// cache on success so the next 2s push confirms.
export const toggleSwitch = async (
  botId: string,
  entityId: string,
  value: boolean,
  token: TOKEN,
): Promise<boolean> => {
  try {
    const res = await authedFetch(`/bots/dashboard/toggle?botId=${enc(botId)}`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entityId, value }),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return data?.success === true;
  } catch (err) {
    console.error("toggle failed:", err);
    return false;
  }
};

// Same endpoint, group flavour: the node side sets every member to `value` in
// one pass, so the UI never fans a group out into per-device calls.
export const toggleDeviceGroup = async (
  botId: string,
  groupName: string,
  value: boolean,
  token: TOKEN,
): Promise<boolean> => {
  try {
    const res = await authedFetch(`/bots/dashboard/toggle?botId=${enc(botId)}`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ groupName, value }),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return data?.success === true;
  } catch (err) {
    console.error("group toggle failed:", err);
    return false;
  }
};

// Send to team chat. "!commands" dispatch like Discord input; the backend
// stamps the authenticated username as sender.
export const sendTeamChat = async (
  botId: string,
  message: string,
  token: TOKEN,
): Promise<boolean> => {
  try {
    const res = await authedFetch(`/bots/dashboard/say?botId=${enc(botId)}`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message }),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return data?.success === true;
  } catch (err) {
    console.error("chat send failed:", err);
    return false;
  }
};

// Place a group at a world point; the node names it after its grid cell and
// answers { success, name }. null = rejected/unreachable.
export const addGroup = async (
  botId: string,
  x: number,
  y: number,
  token: TOKEN,
): Promise<string | null> => {
  try {
    const res = await authedFetch(`/bots/dashboard/addGroup?botId=${enc(botId)}`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x, y }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.success === true && data.name ? String(data.name) : null;
  } catch (err) {
    console.error("addGroup failed:", err);
    return null;
  }
};

export const deleteGroup = async (botId: string, name: string, token: TOKEN): Promise<boolean> => {
  try {
    const res = await authedFetch(`/bots/dashboard/deleteGroup?botId=${enc(botId)}`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return data?.success === true;
  } catch (err) {
    console.error("deleteGroup failed:", err);
    return false;
  }
};

// Add a member by BM id or name — the node does the tiered BM lookup (through
// bm-gateway) and answers a status object the panel renders directly.
export const addGroupMember = async (
  botId: string,
  name: string,
  query: string,
  token: TOKEN,
): Promise<AddMemberResult> => {
  try {
    const res = await authedFetch(`/bots/dashboard/addGroupMember?botId=${enc(botId)}`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, query }),
    });
    if (!res.ok) return { status: "failed" };
    return (await res.json()) as AddMemberResult;
  } catch (err) {
    console.error("addGroupMember failed:", err);
    return { status: "failed" };
  }
};

// Stop tracking a flat !track'd player (tracked panel X). The row disappears
// with the next snapshot push (≤2s); silent on the bot side — no chat line.
export const untrackPlayer = async (
  botId: string,
  bmId: string,
  token: TOKEN,
): Promise<boolean> => {
  try {
    const res = await authedFetch(`/bots/dashboard/untrackPlayer?botId=${enc(botId)}`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bmId }),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return data?.success === true;
  } catch (err) {
    console.error("untrackPlayer failed:", err);
    return false;
  }
};

export const removeGroupMember = async (
  botId: string,
  name: string,
  bmId: string,
  token: TOKEN,
): Promise<boolean> => {
  try {
    const res = await authedFetch(`/bots/dashboard/removeGroupMember?botId=${enc(botId)}`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, bmId }),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return data?.success === true;
  } catch (err) {
    console.error("removeGroupMember failed:", err);
    return false;
  }
};

// The map JPEG can't ride an <img src> (the backend wants the Bearer header),
// so fetch it into a blob URL. Callers own the URL: revoke the previous one
// when replacing it and on unmount, or every wipe leaks ~1MB.
// Map images and overlays are served `immutable` for a year, so the URL — not
// just the ETag — has to identify WHICH map it is. Without this the browser
// keeps serving a map from before the last wipe (it never revalidates an
// immutable entry), and any bad response is pinned for a year with no way to
// recover short of the user clearing their cache. That is exactly what happened
// on 2026-07-30: one server kept drawing a wrong node overlay long after the
// server-side bug was fixed, purely from disk cache.
const cacheBust = (mapVersion?: string | null) =>
  mapVersion ? `&v=${encodeURIComponent(mapVersion)}` : "";

export const fetchMapImage = async (
  botId: string,
  token: TOKEN,
  mapVersion?: string | null,
): Promise<string | null> => {
  try {
    const res = await authedFetch(
      `/bots/dashboard/mapImage?botId=${enc(botId)}${cacheBust(mapVersion)}`,
      token,
    );
    if (!res.ok) return null;
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  } catch (err) {
    console.error("GET mapImage failed:", err);
    return null;
  }
};

// A RustMaps content-CDN overlay (node-spawn heatmap etc.) — a transparent PNG
// the node resolves + caches per wipe (one BM call + one CDN GET). Like the map
// JPEG it can't ride a bare <img src> (needs the Bearer), so it comes back as a
// blob URL the caller owns (revoke on replace/unmount/wipe). null = not
// available yet (BM has no map for this server, or serverInfo not landed).
// One extra map feature: a water well or a god rock, in the SAME world
// coordinate space as MapMeta.monuments (the node does the centring transform).
export interface RustmapsMonument {
  kind: "waterwell" | "godrock";
  label: string;
  x: number;
  y: number;
}

// Water wells + god rocks. Neither Rust+ nor BattleMetrics carries their
// positions, so the node resolves them from the RustMaps v4 API and caches them
// by map id. null = no API key on this stack, or not resolvable yet; the caller
// simply draws no extra markers. Plain JSON, so unlike the overlay there is no
// blob URL to own.
export const fetchRustmapsMonuments = async (
  botId: string,
  token: TOKEN,
  mapVersion?: string | null,
): Promise<RustmapsMonument[] | null> => {
  try {
    const res = await authedFetch(
      `/bots/dashboard/rustmapsMonuments?botId=${enc(botId)}${cacheBust(mapVersion)}`,
      token,
    );
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data) ? (data as RustmapsMonument[]) : null;
  } catch (err) {
    console.error("GET rustmapsMonuments failed:", err);
    return null;
  }
};

export const fetchRustmapsOverlay = async (
  botId: string,
  layer: string,
  token: TOKEN,
  mapVersion?: string | null,
): Promise<string | null> => {
  try {
    const res = await authedFetch(
      `/bots/dashboard/rustmapsLayer?botId=${enc(botId)}&layer=${encodeURIComponent(layer)}` +
        cacheBust(mapVersion),
      token,
    );
    if (!res.ok) return null;
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  } catch (err) {
    console.error("GET rustmapsOverlay failed:", err);
    return null;
  }
};
