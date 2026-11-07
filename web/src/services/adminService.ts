import { TOKEN } from "../types";
import { noteAuthResponse } from "./session";
import type { BotConnection } from "./botservices";

// Admin panel API (backend /admin/**, gated to the "admin" authority).
// The backend aggregates Mongo state and proxies the node-bot runtime stats
// and the bm-gateway ledger, so the SPA only ever talks to /api.

const apiURL = "/api";

const authedFetch = (path: string, token: TOKEN, init: RequestInit = {}) =>
  fetch(`${apiURL}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token ?? ""}`,
      ...init.headers,
    },
  }).then(noteAuthResponse);

export interface AdminBot {
  id: string;
  name: string | null;
  ip: string;
  port: string;
  ownerName: string;
  running: boolean;
  discordBound: boolean;
  sharedWith: number;
  trackedCount: number;
}

export interface AdminUser {
  id: string;
  username: string;
  authorities: string[];
  enabled: boolean;
  // Account creation time (ISO-8601), derived server-side from the Mongo
  // ObjectId — absent for hand-written legacy ids. Powers the "new" note.
  createdAt?: string;
}

// A role the panel is allowed to hand out, described by the backend rather than
// by this file — see Authorities.GRANTABLE. Anything a user holds that is NOT in
// this list ("owner", "service") is shown but never editable.
export interface GrantableAuthority {
  name: string;
  label: string;
  description: string;
}

export interface AdminOverview {
  bots: AdminBot[];
  users: AdminUser[];
  grantableAuthorities: GrantableAuthority[];
  runningCount: number;
}

// Rust+ API usage vs the GAME SERVER's token buckets (node-bot apiLedger.js).
// The sustained per-player ceiling is refillPerSec * 60 = ~180 tokens/min;
// bucket.tokens is a client-side ESTIMATE of the server's 25-token bucket.
export interface RustplusApiStats {
  startedAt: number;
  totalCalls: number;
  totalTokens: number;
  lastMinCalls: number;
  lastMinTokens: number;
  lastHourCalls: number;
  lastHourTokens: number;
  bucket: { tokens: number; cap: number; refillPerSec: number };
  byType: Record<string, { calls: number; tokens: number }>;
}

export interface RuntimeBot {
  botId: string;
  server: string;
  serverName: string;
  wsConnected: boolean;
  discordBound: boolean;
  // 24h without a teammate online: marker/BM polling released, team poll 1/min.
  hibernating?: boolean;
  trackedCount: number;
  bmServerId: string | null;
  bmBlocked: boolean;
  bmBlockKind: string | null;
  rustplus: RustplusApiStats | null;
  // Relay transport (docs/rustplus-relay.md section 7). Optional: older
  // node-bot images do not send them.
  route?: string | null; // "relay" | "direct"
  serverId?: string | null; // Facepunch relay id
  conn?: BotConnection | null; // `detail` here is operator English, fine for admin
}

// Per GAME SERVER, the grain the platform's hard ceiling is keyed on: a server
// accepts 5 concurrent Rust+ websockets per source IP and refuses the 6th
// (measured 2026-07-29). Since the egress pool (node-bot rustplus/egressPool.js)
// `maxConnectionsPerIp` arrives as 5 x the number of egress endpoints, so
// `connections` against it is still literally "how full is this server for
// everyone" — the n/10 on the Servers view means two egress IPs are configured.
// Optional so an older node-bot image renders without it.
export interface RuntimeServer {
  serverKey: string;
  serverName: string | null;
  connections: number;
  connected: number;
  maxConnectionsPerIp: number;
  tokensPerMin: number;
  callsPerMin: number;
  atCeiling: boolean;
}

export interface RuntimeStats {
  now: number;
  bots: RuntimeBot[];
  servers?: RuntimeServer[];
  fcmConnections: number;
  discord: { enabled: boolean; ready: boolean };
  // The node process's own view of the relay gate. Optional (older node-bot).
  relayGate?: Partial<RelayGateState> | null;
}

export interface BmFamilyCounters {
  upstreamLastMin: number;
  upstreamLastHour: number;
  upstreamTotal: number;
  cacheHits: number;
  blocked: number;
  errors: number;
}

export interface BmStats {
  now: number;
  config: { maxRpm: number; burst: number; disabled: boolean; hasToken: boolean };
  breaker: {
    blocked: boolean;
    kind?: string;
    until?: number | null;
    detail?: string;
    since?: number;
    trips: number;
  };
  limiter: { tokens: number; queued: { interactive: number; background: number } };
  cache: { size: number; hits: number; misses: number };
  uptimeSec: number;
  upstreamLastMin: number;
  upstreamLastHour: number;
  // 24 hourly buckets of upstream calls, oldest→newest (last = the in-progress
  // hour). Optional so an older gateway image renders without the chart.
  upstreamByHour?: number[];
  counters: Record<string, BmFamilyCounters>;
  recentCalls: { ts: number; family: string; path: string; status: number; ms: number }[];
  recentErrors: {
    ts: number;
    family: string;
    path: string | null;
    status: number | null;
    kind: string | null;
    detail: string | null;
  }[];
}

const getJson = async <T>(path: string, token: TOKEN): Promise<T | null> => {
  try {
    const res = await authedFetch(path, token, { method: "GET" });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch (err) {
    console.error(`GET ${path} failed:`, err);
    return null;
  }
};

export const getAdminOverview = (token: TOKEN) => getJson<AdminOverview>("/admin/overview", token);
export const getAdminRuntime = (token: TOKEN) => getJson<RuntimeStats>("/admin/runtime", token);
export const getAdminBm = (token: TOKEN) => getJson<BmStats>("/admin/bm", token);

// Backend uptime + Mongo reachability/size — the two health-card facts only the
// backend itself can answer; every other card derives from runtime + bm.
export interface HealthSnapshot {
  uptimeSec: number;
  mongo: { ok: boolean; dataSizeMb?: number };
}

export const getAdminHealth = (token: TOKEN) => getJson<HealthSnapshot>("/admin/health", token);

// One paired smart device from the node-bot's lazy scan (proxied). `kind` and
// `state` are open string unions on the wire — render what arrives.
export interface AdminDevice {
  id: string;
  name: string;
  kind: string; // switch | alarm | monitor | device
  group: string | null;
  state: string; // on | off | armed | ok | unknown
}

// null while the bot is down; devices null while no scan has landed yet (the
// read itself kicks one, so the panel fills within a scan cycle while open).
export interface DevicesSnapshot {
  scannedAt: number | null;
  devices: AdminDevice[] | null;
  groupCount: number | null;
}

export const getAdminBotDevices = (botId: string, token: TOKEN) =>
  getJson<DevicesSnapshot | null>(`/admin/bots/${botId}/devices`, token);

// One row of a bot's chat transcript (backend chat_logs collection; previous
// month auto-drops on the 1st via a Mongo TTL index).
export interface ChatLogRow {
  id: string;
  botId: string;
  kind: "player" | "bot" | "discord" | "system";
  sender: string | null;
  steamId: string | null;
  message: string;
  createdAt: string; // ISO-8601
}

// Newest first. `before` (epoch millis) pages backwards for "Load older".
export const getAdminBotChat = (botId: string, token: TOKEN, limit = 200, before?: number) =>
  getJson<ChatLogRow[]>(
    `/admin/bots/${botId}/chat?limit=${limit}${before ? `&before=${before}` : ""}`,
    token,
  );

// Live team roster from the node-bot's 1/s team poll (proxied). null while the
// bot is down or its first poll hasn't landed yet.
export interface TeamMember {
  steamId: string;
  name: string;
  isOnline: boolean;
  isAlive: boolean;
}

export interface TeamSnapshot {
  leaderSteamId: string | null;
  members: TeamMember[];
}

export const getAdminBotTeam = (botId: string, token: TOKEN) =>
  getJson<TeamSnapshot | null>(`/admin/bots/${botId}/team`, token);

// Live console tail of one service. "backend" is the Spring process's own log
// ring, "node" is proxied from node-bot's control surface, "web" is the nginx
// access+error tail from the shared web_logs volume. counts for backend/node
// are cumulative since process start; for web they cover the visible tail only.
export type ConsoleSource = "backend" | "node" | "web";

export interface ConsoleLine {
  ts: number;
  level: string; // error | warn | info | debug (+ nginx's crit/notice/...)
  text: string;
  routine?: boolean; // web only: a successful asset fetch or API call
}

export interface ConsoleSnapshot {
  available: boolean;
  source: string;
  lines?: ConsoleLine[];
  counts?: { error: number; warn: number };
  routineHidden?: number;
  note?: string;
}

// `routine` applies to the web source only. Left out, the backend hides
// successful asset fetches and API calls — which is nearly every line nginx
// writes, the admin panel's own 10s poll included. Every 4xx/5xx and every page
// load survives the filter, so what remains is arrivals and problems.
export const getAdminConsole = (source: ConsoleSource, token: TOKEN, lines = 300, routine = false) =>
  getJson<ConsoleSnapshot>(`/admin/console/${source}?lines=${lines}&routine=${routine}`, token);

// ---- visitors ----

export interface VisitorSummary {
  available: boolean;
  note?: string;
  days?: number;
  visitors?: number;
  loggedIn?: number;
  anonymous?: number;
  neverTriedLogin?: number;
  accounts?: number;
  pageviews?: number;
  clicks?: number;
  events?: number;
  topPages?: { name: string; count: number }[];
  topClicks?: { name: string; count: number }[];
  perDay?: { day: string; visitors: number; events: number }[];
  recentVisitors?: {
    ip: string;
    user: string | null;
    firstSeen: number;
    lastSeen: number;
    pageviews: number;
    clicks: number;
    pages: number;
  }[];
}

export const getVisitorSummary = (token: TOKEN, days = 7) =>
  getJson<VisitorSummary>(`/admin/analytics/summary?days=${days}`, token);

// Grant or revoke one role on another account. Owner-only server-side; the panel
// hides the controls from everyone else, but that is presentation — the refusal
// is the backend's, and its plain-text reason is what gets shown on failure
// rather than a generic "something went wrong".
export type AuthorityResult = { ok: true } | { ok: false; error: string };

export const setUserAuthority = async (
  username: string,
  authority: string,
  value: boolean,
  token: TOKEN,
): Promise<AuthorityResult> => {
  const query = `authority=${encodeURIComponent(authority)}&value=${value}`;
  try {
    const res = await authedFetch(
      `/admin/users/${encodeURIComponent(username)}/authorities?${query}`,
      token,
      { method: "POST" },
    );
    if (res.ok) return { ok: true };
    const body = (await res.text().catch(() => "")).trim();
    return { ok: false, error: body || `Role change failed (${res.status}).` };
  } catch (err) {
    console.error("Set authority failed:", err);
    return { ok: false, error: "Could not reach the server." };
  }
};

// ---- Rust+ relay gate (docs/rustplus-relay.md section 4) ----
//
// The dead switch: once tripped, node-bot sends zero requests to
// companion-rust.facepunch.com until an operator re-arms it from here. Nothing
// re-arms on a timer.

// One refusal the gate counted. node-bot (rustplus/relayGate.js) sends
// {at, botId, steamId, kind: "429" | "refusal", status}; botId may be the
// pseudo-bot "refresh:<steamId>". The contract does not pin the event shape,
// so every field stays optional and the card renders what arrives.
export interface RelayGateEvent {
  at?: number;
  ts?: number;
  botId?: string;
  steamId?: string | null;
  status?: number | string | null;
  kind?: string;
  reason?: string;
  detail?: string;
}

export interface RelayGateState {
  tripped: boolean;
  reason: string | null;
  since: number | null;
  events: RelayGateEvent[];
  // The node process's own view (GET /admin/relayGate `node`). It can differ from
  // the stored record after a half-done re-arm (record cleared, node still
  // tripped), and the card must still offer re-arm then.
  nodeTripped?: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// null = the backend could not say (older backend without the endpoint, or a
// failed read). The card says "unknown" rather than "open" in that case.
export const getAdminRelayGate = async (token: TOKEN): Promise<RelayGateState | null> => {
  const raw = await getJson<unknown>("/admin/relayGate", token);
  if (!isRecord(raw) || typeof raw.tripped !== "boolean") return null;
  return {
    tripped: raw.tripped,
    reason: typeof raw.reason === "string" && raw.reason ? raw.reason : null,
    since: typeof raw.since === "number" ? raw.since : null,
    events: Array.isArray(raw.events)
      ? raw.events.filter(isRecord).map((e) => e as RelayGateEvent)
      : [],
    nodeTripped: isRecord(raw.node) && raw.node.tripped === true,
  };
};

export type GateActionResult = { ok: true } | { ok: false; error: string };

const postGateAction = async (
  path: string,
  token: TOKEN,
  body?: object,
): Promise<GateActionResult> => {
  try {
    const res = await authedFetch(path, token, {
      method: "POST",
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.ok) return { ok: true };
    const text = (await res.text().catch(() => "")).trim();
    return { ok: false, error: text.slice(0, 300) || `Request failed (${res.status}).` };
  } catch (err) {
    console.error(`POST ${path} failed:`, err);
    return { ok: false, error: "Could not reach the server." };
  }
};

export const rearmRelayGate = (token: TOKEN) => postGateAction("/admin/relayGate/rearm", token);

export const tripRelayGate = (reason: string, token: TOKEN) =>
  postGateAction("/admin/relayGate/trip", token, { reason });

// Admin kill switch / restart for any bot (not just owned ones). "restart" is
// orchestrated by the backend (stop → start, one audit row).
export const adminToggleBot = async (
  botId: string,
  action: "start" | "stop" | "restart",
  token: TOKEN,
): Promise<boolean> => {
  try {
    const res = await authedFetch(`/admin/bots/${botId}/${action}`, token, { method: "POST" });
    return res.ok;
  } catch (err) {
    console.error(`Admin ${action} bot failed:`, err);
    return false;
  }
};
