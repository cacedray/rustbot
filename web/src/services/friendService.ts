// Friends, the standing list and the notification bell (friends & roles).
// Same conventions as botservices.ts: JWT passed in by the caller, every
// response through noteAuthResponse so an expired session logs out.
import { TOKEN } from "../types";
import { noteAuthResponse } from "./session";

const apiURL = "/api";

const enc = (v: string | null | undefined) => encodeURIComponent(v ?? "");

const authedFetch = (path: string, token: TOKEN, init: RequestInit = {}) =>
  fetch(`${apiURL}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token ?? ""}`,
      ...init.headers,
    },
  }).then(noteAuthResponse);

export interface FriendRow {
  username: string;
  steamId: string | null;
  avatarUrl: string | null;
  standing: "trusted" | "officer" | null;
  // Honest presence: on the live team of a running bot we can see — NOT
  // "online in Rust". Null when no watched bot sees them.
  presence: { serverName: string | null; onlineSince: number } | null;
}

export interface StandingRow {
  steamId: string;
  standing: "trusted" | "officer" | null;
  name: string | null;      // last-known in-game name (or Steam persona)
  username: string | null;  // their account, when the steamId has one
  isFriend: boolean;
}

export interface NotificationRow {
  id: string;
  kind: string;
  payload: Record<string, string>;
  read: boolean;
  createdAt: number;
}

// Shape-guarded: the panel spreads these straight into render, so a non-array
// body (proxy error page, half-deployed backend) must degrade to "empty",
// never crash the dashboard.
const asArray = async <T,>(res: Response): Promise<T[]> => {
  if (!res.ok) return [];
  const data = await res.json().catch(() => null);
  return Array.isArray(data) ? (data as T[]) : [];
};

export const getFriends = (token: TOKEN): Promise<FriendRow[]> =>
  authedFetch("/friends", token).then((res) => asArray<FriendRow>(res));

// Resolves the refusal text on failure so the panel can show why ("that
// account has no Steam login linked yet", ...), null on success.
export const sendFriendRequest = async (username: string, token: TOKEN): Promise<string | null> => {
  const res = await authedFetch("/friends/request", token, {
    method: "POST",
    body: JSON.stringify({ username }),
  });
  return res.ok ? null : (await res.text()) || "Request failed.";
};

export const acceptFriendRequest = (username: string, token: TOKEN): Promise<boolean> =>
  authedFetch("/friends/accept", token, {
    method: "POST",
    body: JSON.stringify({ username }),
  }).then((res) => res.ok);

export const declineFriendRequest = (username: string, token: TOKEN): Promise<boolean> =>
  authedFetch("/friends/decline", token, {
    method: "POST",
    body: JSON.stringify({ username }),
  }).then((res) => res.ok);

export const unfriend = (username: string, token: TOKEN): Promise<boolean> =>
  authedFetch(`/friends/${enc(username)}`, token, { method: "DELETE" }).then((res) => res.ok);

export const getStandingList = (token: TOKEN): Promise<StandingRow[]> =>
  authedFetch("/trust", token).then((res) => asArray<StandingRow>(res));

// The per-row setting: none / trusted / officer, account-wide. This is how a
// friend's command rights are changed without unfriending them.
export const setStanding = (
  steamId: string,
  standing: "trusted" | "officer" | null,
  token: TOKEN,
): Promise<boolean> =>
  authedFetch(`/trust/${enc(steamId)}`, token, {
    method: "PUT",
    body: JSON.stringify({ standing: standing ?? "none" }),
  }).then((res) => res.ok);

export const getNotifications = async (
  token: TOKEN,
): Promise<{ unread: number; notifications: NotificationRow[] }> => {
  const res = await authedFetch("/notifications", token);
  const empty = { unread: 0, notifications: [] };
  if (!res.ok) return empty;
  const data = await res.json().catch(() => null);
  if (!data || !Array.isArray(data.notifications)) return empty;
  return { unread: Number(data.unread) || 0, notifications: data.notifications };
};

export const markNotificationsRead = (token: TOKEN): Promise<boolean> =>
  authedFetch("/notifications/read", token, { method: "POST" }).then((res) => res.ok);

// Wipe-auth from the live team panel (owner or officer): Member on this bot
// until the map wipes.
export const setWipeAuth = (
  botId: string,
  steamId: string,
  grant: boolean,
  token: TOKEN,
): Promise<boolean> =>
  authedFetch(`/bots/dashboard/wipeAuth?botId=${enc(botId)}`, token, {
    method: "POST",
    body: JSON.stringify({ steamId, grant }),
  }).then((res) => res.ok);
