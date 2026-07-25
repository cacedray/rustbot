import { LoginApiResult } from "../types";

const BASE_URL = "/api/auth";

export const loginApi = async (username: string, password: string): Promise<LoginApiResult | null> => {
  try {
    const res = await fetch(`${BASE_URL}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });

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
      return { ok: false, error: "That auth code is invalid, expired, or already used." };
    }
    return { ok: false, error: body || `Registration failed (${res.status}).` };
  } catch (err) {
    console.error("Register failed:", err);
    return { ok: false, error: "Could not reach the server." };
  }
};