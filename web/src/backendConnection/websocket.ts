import { BotData } from "../types";
import { DashboardChatRow, DashboardSnapshot } from "../services/dashboardService";

const wsURL = "/ws/ws";

// Keep-alive: browsers can't send protocol-level pings, so we app-ping. A NAT
// router / proxy drops idle websockets WITHOUT firing a close event — the
// socket looks OPEN but nothing ever arrives again (the "stop button stays
// green until reload" bug). Pinging keeps the path warm, and the watchdog
// force-closes a socket that stopped answering so the reconnect loop kicks in.
const PING_INTERVAL_MS = 25_000;
const DEAD_AFTER_MS = 75_000; // no frame (incl. pong) for this long -> dead

let socket: WebSocket | null = null;
let reconnectInterval: ReturnType<typeof setInterval> | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let lastActivity = 0;

// Set by closeWebSocket so the 'close' handler knows this teardown was WANTED.
// Without it, logging out did not end the session: closeWebSocket cleared the
// reconnect timer synchronously, then socket.close() fired 'close'
// asynchronously, which re-armed a 5s reconnect loop that kept authenticating
// with the just-"logged-out" token. On a shared machine the previous user's
// data carried on streaming behind the login page.
let intentionalClose = false;

type BotUpdateCallback = (bots: BotData[]) => void;

let onBotsUpdate: BotUpdateCallback | null = null;

// Live-dashboard envelope pushed by the backend's DashboardStreamService.
// Frame discrimination on this channel: a raw JSON ARRAY is the legacy bot
// list, an OBJECT carries a `type` — that split keeps old and new payloads
// coexisting on one socket.
export interface DashboardPush {
  type: "dashboard";
  botId: string;
  snapshot: DashboardSnapshot | null;
  chat?: DashboardChatRow[]; // newest first; absent on backend Mongo blips
  error?: "bot-offline" | "node-unreachable" | "forbidden";
}

type DashboardCallback = (msg: DashboardPush) => void;

// Survives socket drops on purpose: every reconnect replays the subscriptions
// (the backend forgets them with the session), so an all-day dashboard tab
// heals itself. Page unmount removes its own entry via unsubscribeDashboard.
const dashboardSubs = new Map<string, DashboardCallback>();

// A notification pushed live (friend request/accept — the header bell).
// Server-side persisted; this push only spares the bell a poll.
export interface NotificationPush {
  type: "notification";
  unread: number;
  notification: {
    id: string;
    kind: string;
    payload: Record<string, string>;
    read: boolean;
    createdAt: number;
  };
}

type NotificationCallback = (msg: NotificationPush) => void;

// Same lifetime rule as dashboardSubs: survives reconnects, the bell removes
// itself on unmount. A Set because several mounted bells (rare, but two tabs'
// headers in one SPA instance is possible) all want the push.
const notificationSubs = new Set<NotificationCallback>();

export const subscribeNotifications = (cb: NotificationCallback) => {
  notificationSubs.add(cb);
};

export const unsubscribeNotifications = (cb: NotificationCallback) => {
  notificationSubs.delete(cb);
};

const sendIfOpen = (payload: object) => {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
};

export const subscribeDashboard = (botId: string, cb: DashboardCallback) => {
  dashboardSubs.set(botId, cb);
  sendIfOpen({ type: "subscribe", botId });
};

export const unsubscribeDashboard = (botId: string) => {
  dashboardSubs.delete(botId);
  sendIfOpen({ type: "unsubscribe", botId });
};

// Shape pushed by the backend status websocket — matches BotData except that
// addedUsers may be omitted.
type RawBot = Omit<BotData, "addedUsers"> & { addedUsers?: string[] };

const toBotData = (attrs: RawBot): BotData => ({
  botId: attrs.botId,
  serverName: attrs.serverName,
  serverIp: attrs.serverIp,
  serverPort: attrs.serverPort,
  running: attrs.running,
  ownerName: attrs.ownerName,
  addedUsers: attrs.addedUsers ?? [],
  isOwner: attrs.isOwner,
  // Older backend frames without the ACL flags: owners keep everything,
  // shared users read as view-only until the next full push.
  canInput: attrs.canInput ?? attrs.isOwner,
  canPower: attrs.canPower ?? attrs.isOwner,
  dc: attrs.dc,
});

const stopPinging = () => {
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
};

const startPinging = () => {
  stopPinging();
  lastActivity = Date.now();
  pingTimer = setInterval(() => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (Date.now() - lastActivity > DEAD_AFTER_MS) {
      // Half-open socket: close it ourselves so the close handler reconnects.
      socket.close();
      return;
    }
    socket.send("ping");
  }, PING_INTERVAL_MS);
};

export const initWebSocket = (onUpdate: BotUpdateCallback, token: string | null) => {
  // Always adopt the latest callback — the old code skipped this when a socket
  // was already open, leaving frames wired to a stale handler.
  onBotsUpdate = onUpdate;
  if (!token) {
    console.warn("No auth token, WebSocket not initialized");
    return;
  }
  if (socket && socket.readyState === WebSocket.OPEN) {
    // Re-mount on a live socket (e.g. browser back from /admin): the server
    // only pushes the bot list on connect and on changes, so ask it to
    // re-send — otherwise a wiped/stale list stays empty until a reload.
    socket.send("refresh");
    return;
  }
  // CONNECTING counts as busy. Only OPEN was checked, so a dial that had not
  // finished fell straight through to `new WebSocket` below and the previous
  // object was dropped WITHOUT close() — listeners still attached, handshake
  // still in flight. With the reconnect loop ticking every 5s, a backend whose
  // upgrade takes longer than that (TCP accepted, handshake stalled: exactly
  // what a restart under load looks like) built one socket per tick. When it
  // recovered, every queued handshake completed at once and each one replayed
  // every dashboard subscription and stayed open forever, because only the
  // newest is ever pinged or closed. One tab, N authenticated sessions, each
  // with its own 30s re-verification read — a self-inflicted connection storm
  // aimed at a backend that was already struggling.
  if (socket && socket.readyState === WebSocket.CONNECTING) {
    return;
  }

  // A deliberate new connection cancels any previous deliberate teardown.
  intentionalClose = false;
  // The token rides the Sec-WebSocket-Protocol header ("bearer" + the JWT) —
  // the browser WebSocket API's only header-shaped carrier. It used to be a
  // ?token= query parameter, which landed in nginx/Cloudflare access logs.
  // The server answers "bearer" as the selected subprotocol (JWT chars are
  // all legal RFC 6455 token chars, dots included).
  // Whatever we are replacing (CLOSING, or CLOSED but not yet cleared) goes
  // first. The guard above means this can no longer be a live handshake, but
  // dropping a socket without closing it is how the leak started.
  if (socket) {
    try {
      socket.close();
    } catch {
      // Already closing or closed: nothing to do.
    }
  }
  socket = new WebSocket(wsURL, ["bearer", token]);

  socket.addEventListener("open", () => {
    if (reconnectInterval) {
      clearInterval(reconnectInterval);
      reconnectInterval = null;
    }
    startPinging();
    // Fresh socket = the backend knows nothing about us — replay every live
    // dashboard subscription so the pushes resume without a page reload.
    for (const botId of dashboardSubs.keys()) {
      sendIfOpen({ type: "subscribe", botId });
    }
  });

  socket.addEventListener("message", (event) => {
    lastActivity = Date.now();
    if (event.data === "pong") return; // heartbeat answer, not a payload
    try {
      const data = JSON.parse(event.data);
      if (Array.isArray(data)) {
        onBotsUpdate?.((data as RawBot[]).map(toBotData));
      } else if (data && data.type === "dashboard") {
        dashboardSubs.get(data.botId)?.(data as DashboardPush);
      } else if (data && data.type === "notification") {
        notificationSubs.forEach((cb) => cb(data as NotificationPush));
      }
    } catch (err) {
      console.error("Invalid WS message:", err);
    }
  });

  socket.addEventListener("close", () => {
    stopPinging();
    if (intentionalClose) return; // logout / unmount — do not resurrect it
    scheduleReconnect(token);
  });

  socket.addEventListener("error", () => {
    socket?.close();
  });
};

const scheduleReconnect = (token: string) => {
  if (reconnectInterval || !onBotsUpdate) return;
  reconnectInterval = setInterval(() => {
    initWebSocket(onBotsUpdate!, token);
  }, 5000);
};

export const closeWebSocket = () => {
  // Order matters: the flag must be set BEFORE close(), because the 'close'
  // event that re-armed the reconnect loop fires after this function returns.
  intentionalClose = true;
  stopPinging();
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    socket.close();
  }
  socket = null;
  // Belt and braces: scheduleReconnect also refuses to run without a callback.
  onBotsUpdate = null;
  if (reconnectInterval) {
    clearInterval(reconnectInterval);
    reconnectInterval = null;
  }
};
