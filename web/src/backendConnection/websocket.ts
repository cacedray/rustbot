import { BotData } from "../types";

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

type BotUpdateCallback = (bots: BotData[]) => void;

let onBotsUpdate: BotUpdateCallback | null = null;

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

  socket = new WebSocket(`${wsURL}?token=${token}`);

  socket.addEventListener("open", () => {
    if (reconnectInterval) {
      clearInterval(reconnectInterval);
      reconnectInterval = null;
    }
    startPinging();
  });

  socket.addEventListener("message", (event) => {
    lastActivity = Date.now();
    if (event.data === "pong") return; // heartbeat answer, not a bot list
    try {
      const data: RawBot[] = JSON.parse(event.data);
      onBotsUpdate?.(data.map(toBotData));
    } catch (err) {
      console.error("Invalid WS message:", err);
    }
  });

  socket.addEventListener("close", () => {
    stopPinging();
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
  stopPinging();
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    socket.close();
  }
  socket = null;
  if (reconnectInterval) {
    clearInterval(reconnectInterval);
    reconnectInterval = null;
  }
};
