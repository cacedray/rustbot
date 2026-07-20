import { TOKEN } from "../types";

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
  });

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

export interface DashboardEvents {
  heli: EventTrack;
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

export interface DashboardServerInfo {
  name: string | null;
  mapSize: number | null;
  wipeTime: number | null;
  players: number;
  maxPlayers: number;
}

// One /ws push frame's payload (node-bot gm/dashboardSnapshot.js). Sub-fields
// are null while the bot's polls haven't landed yet (first ~2s, or mid-wipe).
export interface DashboardSnapshot {
  now: number;
  server: DashboardServerInfo | null;
  mapVersion: string | null;
  team: DashboardTeam | null;
  events: DashboardEvents | null;
  vendys: DashboardVendy[];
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
    const res = await authedFetch(`/bots/dashboard/mapMeta?botId=${botId}`, token);
    if (!res.ok) return null;
    return (await res.json()) as MapMeta | null;
  } catch (err) {
    console.error("GET mapMeta failed:", err);
    return null;
  }
};

// The map JPEG can't ride an <img src> (the backend wants the Bearer header),
// so fetch it into a blob URL. Callers own the URL: revoke the previous one
// when replacing it and on unmount, or every wipe leaks ~1MB.
export const fetchMapImage = async (botId: string, token: TOKEN): Promise<string | null> => {
  try {
    const res = await authedFetch(`/bots/dashboard/mapImage?botId=${botId}`, token);
    if (!res.ok) return null;
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  } catch (err) {
    console.error("GET mapImage failed:", err);
    return null;
  }
};
