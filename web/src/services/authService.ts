import { LoginApiResult } from "../types";

const BASE = process.env.SERVER_DNS + "/" + process.env.BACKEND_PORT

const AUTH_URL = BASE + "/auth";
const ME_URL = BASE + "/bots/me"

export const loginApi = async (username: string, password: string): Promise<LoginApiResult | null> => {
  try {
    const res = await fetch(`${AUTH_URL}/login`, {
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

export const registerApi = async (username: string, password: string, oneTimeToken: string) => {
  try {
    const res = await fetch(`${AUTH_URL}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, oneTimeToken }),
    });

    if (!res.ok) {
      return null;
    }

    const data = await res.json();
    return data;
  } catch (err) {
    console.error("Register failed:", err);
    return null;
  }
};

export const getUser = async (token: string): Promise<string | null> => {

  try {
    const res = await fetch(ME_URL, {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`
      },
    });
    if (!res.ok) {
      return null;
    }
    const text = await res.text();
    const match = text.match(/Username=(.*?),/);
    return match ? match[1] : null;
  }
  catch (err) {
    console.error("Token check failed:", err)
    return null
  }
}