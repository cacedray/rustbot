import { TOKEN } from "../types";
import { noteAuthResponse } from "./session";

const apiURL = "/api";

interface FCMSTATUS {
  state: "on" | "off";
}

/**
 * Query-string values were interpolated raw — `encodeURIComponent` appeared
 * nowhere in this file. A username containing `&`, `#` or `=` silently became
 * extra parameters, so "add user" on a name like `bob&botId=x` sent something
 * other than what it read as.
 */
const enc = (value: string) => encodeURIComponent(value ?? "");

/**
 * Thin wrapper around fetch that attaches the auth header and the API base URL.
 * Every bot/user endpoint goes through here so the boilerplate lives in one place.
 */
const authedFetch = (path: string, token: TOKEN, init: RequestInit = {}) =>
  fetch(`${apiURL}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token ?? ""}`,
      ...init.headers,
    },
  }).then(noteAuthResponse);

/**
 * Completes the "Link with Rust+" flow: sends the Steam-login auth token (captured
 * by the browser extension) to the backend, which registers with FCM/Expo/Rust+
 * via the node-bot, stores the credentials and (re)starts the FCM listener.
 */
export type LinkResult = { ok: true } | { ok: false; message: string | null };

export const linkRustPlus = async (authToken: string, token: TOKEN): Promise<LinkResult> => {
  try {
    const res = await authedFetch("/user/linkRustPlus", token, {
      method: "POST",
      body: JSON.stringify({ authToken }),
    });
    if (res.ok) return { ok: true };
    // 409 (wrong or missing Steam login) and 429 (too many attempts) carry a
    // sentence written for the user; anything else falls back to the generic text.
    if (res.status === 409 || res.status === 429) {
      const text = (await res.text().catch(() => "")).trim();
      return { ok: false, message: text && text.length <= 200 && !text.startsWith("{") ? text : null };
    }
    return { ok: false, message: null };
  } catch (err) {
    console.error("Link Rust+ failed:", err);
    return { ok: false, message: null };
  }
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// ---- Rust+ connection state (docs/rustplus-relay.md, section 5) ----
//
// One per running bot, computed node-side (rustplus/connState.js) and carried
// three ways with the same shape: GET /bots/connections (the bot list), the
// dashboard snapshot's `connection`, and /stats' per-bot `conn` (admin).
//
// `state` is typed as an open string on purpose. A node-bot newer than this
// file may add a state; utils/rustplusStatus.ts renders an unknown one as
// nothing at all rather than guessing at copy for it.
export type ConnState =
  | "connected"
  | "connecting"
  | "server_offline"
  | "relink_needed"
  | "repair_needed"
  | "pairing_rejected"
  | "account_busy"
  | "relay_paused"
  | "down";

export interface BotConnection {
  state: string; // a ConnState, open on the wire
  route?: string | null; // "relay" | "direct"
  since?: number | null;
  // Operator English for logs and the admin panel. NEVER rendered to users:
  // the web maps `state` to its own copy instead.
  detail?: string | null;
  serverStatus?: string | null; // BM's verdict: "online" | "offline" | "unknown"
}

export type BotConnections = Record<string, BotConnection>;

// "unsupported" is an older backend that has no such endpoint (404): the caller
// stops asking. "error" is a transient miss: the caller keeps its last map.
export type ConnectionsResult =
  | { kind: "ok"; connections: BotConnections }
  | { kind: "unsupported" }
  | { kind: "error" };

export const getBotConnections = async (token: TOKEN): Promise<ConnectionsResult> => {
  try {
    const res = await authedFetch("/bots/connections", token, { method: "GET" });
    if (res.status === 404 || res.status === 405 || res.status === 501) return { kind: "unsupported" };
    if (!res.ok) return { kind: "error" };
    const text = await res.text();
    if (!text.trim()) return { kind: "ok", connections: {} };
    const data: unknown = JSON.parse(text);
    const connections: BotConnections = {};
    if (isObject(data)) {
      for (const [botId, value] of Object.entries(data)) {
        if (isObject(value) && typeof value.state === "string") {
          connections[botId] = value as unknown as BotConnection;
        }
      }
    }
    return { kind: "ok", connections };
  } catch (err) {
    console.error("Fetch bot connections failed:", err);
    return { kind: "error" };
  }
};

// The account's Rust+ link: the Steam companion token Facepunch issued at the
// last "Link with Rust+" (14 days, renewed weekly by the backend). All times are
// epoch ms. `rejected` = Facepunch refused the stored token and no newer link
// exists, so the user has to link again.
export interface RustPlusLinkStatus {
  linked: boolean;
  steamId: string | null;
  issuedAt: number | null;
  expiresAt: number | null;
  refreshedAt: number | null;
  rejected: boolean;
  // Why the link cannot be used for bots, when the backend knows:
  // "no_steam_login" | "steam_mismatch" | "expired" | "rejected" | null.
  reason: string | null;
}

// The token's own claims are epoch SECONDS; the contract says this endpoint
// answers ms. A value below 1e11 cannot be a real ms timestamp (that is 1973)
// but is a plausible seconds one, so it is read as seconds rather than shown
// as a date in January 1970.
const epochMs = (v: unknown): number | null => {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null;
  return v < 1e11 ? v * 1000 : v;
};

// null = the backend could not say (older backend without the endpoint, or a
// failed request). Callers fall back to savedJson's plain `linked`.
export const getRustPlusLink = async (token: TOKEN): Promise<RustPlusLinkStatus | null> => {
  try {
    const res = await authedFetch("/user/rustplusLink", token, { method: "GET" });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    if (!isObject(data) || typeof data.linked !== "boolean") return null;
    return {
      linked: data.linked,
      steamId: typeof data.steamId === "string" ? data.steamId : null,
      issuedAt: epochMs(data.issuedAt),
      expiresAt: epochMs(data.expiresAt),
      refreshedAt: epochMs(data.refreshedAt),
      rejected: data.rejected === true,
      reason: typeof data.reason === "string" && data.reason ? data.reason : null,
    };
  } catch (err) {
    console.error("Fetch Rust+ link status failed:", err);
    return null;
  }
};

// Linked-state only. This endpoint used to return the whole credentials
// document — Rust+ auth token, Expo token, FCM secrets — even though the UI only
// ever wanted the device tail. It now answers {linked, deviceTail} and the
// tokens never leave the backend.
export interface CredentialStatus {
  linked: boolean;
  deviceTail: string | null;
}

export const savedJson = async (token: TOKEN): Promise<CredentialStatus> => {
  try {
    const res = await authedFetch("/user/getCred", token, { method: "GET" });
    if (!res.ok) throw new Error("Failed to fetch credential status");
    return (await res.json()) as CredentialStatus;
  } catch (err) {
    console.error("Fetch credential status failed:", err);
    throw err;
  }
};

// Irreversible: erases the account, its servers, their transcripts and the stored
// Rust+ credentials. The confirmation gate lives in the UI.
export const deleteOwnAccount = async (token: TOKEN): Promise<boolean> => {
  try {
    const res = await authedFetch("/user/me", token, { method: "DELETE" });
    return res.ok;
  } catch (err) {
    console.error("Account deletion failed:", err);
    return false;
  }
};

export const startListen = async (token: TOKEN): Promise<boolean> => {
  try {
    const res = await authedFetch("/user/fcmListen", token, { method: "GET" });
    const data: FCMSTATUS = await res.json();
    return data.state === "on";
  } catch (err) {
    console.error("Start listen failed:", err);
    return false;
  }
};

export const getFcmState = async (token: TOKEN): Promise<boolean> => {
  try {
    const res = await authedFetch("/user/getFCMState", token, { method: "GET" });
    const data: FCMSTATUS = await res.json();
    return data.state === "on";
  } catch (err) {
    console.error("Get FCM state failed:", err);
    return false;
  }
};

// What this account is allowed. maxRunningBots is per account (a tier can raise
// it), so the dashboard asks rather than hardcoding the number it counts against.
export interface BotLimits {
  /** How many servers may be paired at all. null = no limit, which is the default. */
  maxBots: number | null;
  /** How many of them may be running at the same time. */
  maxRunningBots: number;
}

export const getBotLimits = async (token: TOKEN): Promise<BotLimits | null> => {
  try {
    const res = await authedFetch("/bots/limits", token, { method: "GET" });
    if (!res.ok) return null;
    return (await res.json()) as BotLimits;
  } catch (err) {
    console.error("Fetch bot limits failed:", err);
    return null;
  }
};

export const deleteBot = async (botId: string, token: TOKEN): Promise<boolean> => {
  try {
    const res = await authedFetch(`/bots/delete?botId=${enc(botId)}`, token, { method: "POST" });
    return res.ok;
  } catch (err) {
    console.error("Delete bot failed:", err);
    return false;
  }
};

// A refused start (409, one-Rustbot-per-team rule) carries its explanation as
// the plain-text body — pass it up so the UI can show it instead of a switch
// that silently snaps back.
export const toggleBot = async (
  botId: string,
  toggle: string,
  token: TOKEN,
): Promise<{ ok: boolean; refusal?: string }> => {
  try {
    const res = await authedFetch(`/bots/${toggle}?botId=${enc(botId)}`, token, { method: "POST" });
    if (res.ok) return { ok: true };
    if (res.status === 409) {
      const refusal = await res.text().catch(() => "");
      return { ok: false, refusal: refusal || "The bot could not be started." };
    }
    return { ok: false };
  } catch (err) {
    console.error("Toggle bot failed:", err);
    return { ok: false };
  }
};

export const removeUser = async (botId: string, username: string, token: TOKEN): Promise<boolean> => {
  try {
    const res = await authedFetch(`/bots/removeUser?botId=${enc(botId)}&username=${enc(username)}`, token, {
      method: "POST",
    });
    return res.ok;
  } catch (err) {
    console.error("Remove user failed:", err);
    return false;
  }
};

// Mints a one-time Discord pairing token for the logged-in user. They paste it into
// Discord as `!pair <token>` to link their Discord account. Returns the
// token string, or null on failure.
export const generatePairingToken = async (token: TOKEN): Promise<string | null> => {
  try {
    const res = await authedFetch("/discord/pairToken", token, { method: "POST" });
    if (!res.ok) return null;
    const value = (await res.text()).trim();
    return value && value !== "Forbidden" ? value : null;
  } catch (err) {
    console.error("Generate pairing token failed:", err);
    return null;
  }
};

// Whether the node-bot runtime is currently connected to the backend.
export const getSystemStatus = async (token: TOKEN): Promise<boolean> => {
  try {
    const res = await authedFetch("/system/status", token, { method: "GET" });
    if (!res.ok) return false;
    const data: { botAppRunning: boolean } = await res.json();
    return data.botAppRunning;
  } catch (err) {
    console.error("Get system status failed:", err);
    return false;
  }
};

export const addUser = async (botId: string, username: string, token: TOKEN): Promise<boolean> => {
  try {
    const res = await authedFetch(`/bots/addUser?botId=${enc(botId)}&username=${enc(username)}`, token, {
      method: "POST",
    });
    return res.ok;
  } catch (err) {
    console.error("Add user failed:", err);
    return false;
  }
};
