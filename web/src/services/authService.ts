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

export const registerApi = async (username: string, password: string, oneTimeToken: string) => {
  try {
    const res = await fetch(`${BASE_URL}/register`, {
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