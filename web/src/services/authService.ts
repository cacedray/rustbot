import { LoginApiResult } from "../types";

const BASE_URL = "/api/auth";

// "badcreds" / "locked" are distinguished from null (server unreachable /
// server error) so the form can say the right thing — every failure used to
// collapse into null and read as "wrong password", even when the backend was
// simply down.
export type LoginApiOutcome = LoginApiResult | "badcreds" | "locked" | null;

export const loginApi = async (username: string, password: string): Promise<LoginApiOutcome> => {
  try {
    const res = await fetch(`${BASE_URL}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });

    if (res.status === 401 || res.status === 400) return "badcreds";
    // The per-account lockout (10 wrong passwords / 15 min) answers 429.
    if (res.status === 429) return "locked";
    if (!res.ok) {
      return null;
    }

    const data = await res.json()
    return data;
  } catch (err) {
    console.error("Login failed:", err);
    return null;
  }
};

// Tell the backend to bump this account's token version, so the token we are
// about to drop stops working everywhere — including any copy of it that left
// this browser. Best-effort: local state is cleared regardless, because a user
// who pressed "log out" must end up logged out even if the network is down.
export const logoutApi = async (token: string | null): Promise<void> => {
  if (!token) return;
  try {
    await fetch(`${BASE_URL}/logout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch (err) {
    console.warn("Logout call failed; clearing local session anyway:", err);
  }
};

// Hydrate a session from a bare JWT — what the Steam callback leaves in the
// URL fragment. Answers the same shape as /auth/login.
export const meApi = async (token: string): Promise<LoginApiResult | null> => {
  try {
    const res = await fetch(`${BASE_URL}/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (err) {
    console.error("Session hydrate failed:", err);
    return null;
  }
};

// Slide the session forward: hand in the current token, get a fresh 24h one
// (plus an up-to-date bot list and permissions — same payload as /auth/login).
// "expired" is distinguished from null so the caller can tell "this session is
// genuinely over, log out" from "the backend is unreachable, keep what we have".
export type RefreshOutcome = LoginApiResult | "expired" | null;

export const refreshApi = async (token: string): Promise<RefreshOutcome> => {
  try {
    const res = await fetch(`${BASE_URL}/refresh`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401 || res.status === 403) return "expired";
    if (!res.ok) return null;
    return await res.json();
  } catch (err) {
    // Offline, backend down, tab woken with no network — none of those mean the
    // session ended, so the existing token is kept until it actually expires.
    console.warn("Session refresh failed; keeping the current token:", err);
    return null;
  }
};

// Re-read just the caller's authorities. Separate from /auth/refresh because the
// two answer different questions: refresh is "keep me signed in" (mints a token,
// rebuilds the bot list) and is deliberately rate-limited to once an hour, while
// this is "what am I allowed to do right now" and needs to be current — a role
// granted while someone is signed in has to show up without a re-login.
//
// null on any failure, including 401: an unreachable backend is not a reason to
// strip a menu the user legitimately has. The session-expiry path owns that.
export const permissionsApi = async (token: string): Promise<string[] | null> => {
  try {
    const res = await fetch(`${BASE_URL}/permissions`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data?.permissions) ? (data.permissions as string[]) : null;
  } catch {
    return null;
  }
};

export type SteamAuthResult =
  | { ok: true; data: LoginApiResult }
  | { ok: false; error: string };

// Finish a first-time Steam sign-in: the short-lived ticket proves which
// SteamID was verified; the invite code is what actually admits the account.
export const steamRegisterApi = async (
  ticket: string,
  username: string,
  oneTimeToken: string,
): Promise<SteamAuthResult> => {
  try {
    const res = await fetch(`${BASE_URL}/steam/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticket, username, oneTimeToken }),
    });
    if (res.ok) return { ok: true, data: await res.json() };
    const body = (await res.text().catch(() => "")).trim();
    if (res.status === 401) {
      return {
        ok: false,
        error: body || "That invite code is invalid, expired, or already used.",
      };
    }
    return { ok: false, error: body || `Registration failed (${res.status}).` };
  } catch (err) {
    console.error("Steam register failed:", err);
    return { ok: false, error: "Could not reach the server." };
  }
};

// Attach the verified SteamID to an existing password account (migration).
export const steamLinkApi = async (
  ticket: string,
  username: string,
  password: string,
): Promise<SteamAuthResult> => {
  try {
    const res = await fetch(`${BASE_URL}/steam/link`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticket, username, password }),
    });
    if (res.ok) return { ok: true, data: await res.json() };
    const body = (await res.text().catch(() => "")).trim();
    if (res.status === 401) return { ok: false, error: "Wrong username or password." };
    if (res.status === 429) return { ok: false, error: "Too many attempts - wait a minute." };
    return { ok: false, error: body || `Linking failed (${res.status}).` };
  } catch (err) {
    console.error("Steam link failed:", err);
    return { ok: false, error: "Could not reach the server." };
  }
};

export type RegisterResult = { ok: true } | { ok: false; error: string };

// /auth/register answers in PLAIN TEXT ("User registered successfully"), not
// JSON. This used to res.json() it, which threw on every SUCCESSFUL signup and
// was caught as a failure — so the account was created, the form said
// "Registration Error", and the retry hit 401 because the one-time code had
// already been spent. Read the body as text and let the status decide.
export const registerApi = async (
  username: string,
  password: string,
  oneTimeToken: string,
): Promise<RegisterResult> => {
  try {
    const res = await fetch(`${BASE_URL}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, oneTimeToken }),
    });

    if (res.ok) return { ok: true };

    const body = (await res.text().catch(() => "")).trim();
    if (res.status === 401) {
      return { ok: false, error: "That invite code is invalid, expired, or already used." };
    }
    return { ok: false, error: body || `Registration failed (${res.status}).` };
  } catch (err) {
    console.error("Register failed:", err);
    return { ok: false, error: "Could not reach the server." };
  }
};