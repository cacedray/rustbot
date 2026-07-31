import { BotFormData, TOKEN } from "../types";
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

export const addBot = async (botData: BotFormData, token: TOKEN): Promise<boolean> => {
  try {
    const res = await authedFetch("/bots/new", token, {
      method: "POST",
      body: JSON.stringify(botData),
    });
    return res.ok;
  } catch (err) {
    console.error("Add bot failed:", err);
    return false;
  }
};

export const uploadJson = async (jsonData: string, token: TOKEN): Promise<boolean> => {
  try {
    const res = await authedFetch("/user/upCred", token, {
      method: "POST",
      body: jsonData,
    });
    return res.ok;
  } catch (err) {
    console.error("Upload JSON failed:", err);
    return false;
  }
};

/**
 * Completes the "Link with Rust+" flow: sends the Steam-login auth token (captured
 * by the browser extension) to the backend, which registers with FCM/Expo/Rust+
 * via the node-bot, stores the credentials and (re)starts the FCM listener.
 */
export const linkRustPlus = async (authToken: string, token: TOKEN): Promise<boolean> => {
  try {
    const res = await authedFetch("/user/linkRustPlus", token, {
      method: "POST",
      body: JSON.stringify({ authToken }),
    });
    return res.ok;
  } catch (err) {
    console.error("Link Rust+ failed:", err);
    return false;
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

// Asks the backend to mint a registration token (admin only). Returns the token
// string, or null if the user isn't allowed / the request failed.
export const generateRegistrationToken = async (token: TOKEN): Promise<string | null> => {
  try {
    const res = await authedFetch("/user/genToken", token, { method: "GET" });
    if (!res.ok) return null;
    const value = (await res.text()).trim();
    return value && value !== "Forbidden" ? value : null;
  } catch (err) {
    console.error("Generate registration token failed:", err);
    return null;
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
