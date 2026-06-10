import { BotData } from "../types";

const wsURL = "/ws/ws";

let socket: WebSocket | null = null;
let reconnectInterval: ReturnType<typeof setInterval> | null = null;

type BotUpdateCallback = (bots: BotData[]) => void;
type SystemStatusCallback = (isOnline: boolean) => void;

let onBotsUpdate: BotUpdateCallback | null = null;
let onSystemStatusChange: SystemStatusCallback | null = null;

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

export const initWebSocket = (
  onUpdate: BotUpdateCallback,
  onStatus: SystemStatusCallback,
  token: string | null,
) => {
  if (!token) {
    console.warn("No auth token, WebSocket not initialized");
    return;
  }
  if (socket && socket.readyState === WebSocket.OPEN) return;

  socket = new WebSocket(`${wsURL}?token=${token}`);
  onBotsUpdate = onUpdate;
  onSystemStatusChange = onStatus;

  socket.addEventListener("open", () => {
    onSystemStatusChange?.(true);
    if (reconnectInterval) {
      clearInterval(reconnectInterval);
      reconnectInterval = null;
    }
  });

  socket.addEventListener("message", (event) => {
    try {
      const data: RawBot[] = JSON.parse(event.data);
      onBotsUpdate?.(data.map(toBotData));
    } catch (err) {
      console.error("Invalid WS message:", err);
    }
  });

  socket.addEventListener("close", () => {
    onSystemStatusChange?.(false);
    scheduleReconnect(token);
  });

  socket.addEventListener("error", () => {
    socket?.close();
  });
};

const scheduleReconnect = (token: string) => {
  if (reconnectInterval || !onBotsUpdate || !onSystemStatusChange) return;
  reconnectInterval = setInterval(() => {
    initWebSocket(onBotsUpdate!, onSystemStatusChange!, token);
  }, 5000);
};

export const closeWebSocket = () => {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    socket.close();
  }
  socket = null;
  if (reconnectInterval) {
    clearInterval(reconnectInterval);
    reconnectInterval = null;
  }
};
