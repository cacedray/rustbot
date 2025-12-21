import { BotData } from "../types";

const wsURL = process.env.SERVER_DNS + "/" + process.env.BACKEND_PORT + "/ws";

let socket: WebSocket | null = null;
let reconnectInterval: NodeJS.Timeout | null = null;

type BotUpdateCallback = (bots: BotData[]) => void;
type SystemStatusCallback = (isOnline: boolean) => void;

let onBotsUpdate: BotUpdateCallback | null = null;
let onSystemStatusChange: SystemStatusCallback | null = null;


export const initWebSocket = (onUpdate: BotUpdateCallback, onStatus: SystemStatusCallback, token: string | null) => {
  if (!token) {
    console.warn("No auth token, WebSocket not initialized");
    localStorage.removeItem("authToken");
    localStorage.removeItem("userName")
    window.location.href = "/login";
    return;
  }
  if (socket && socket.readyState === WebSocket.OPEN) return;
  const wsWithToken = `${wsURL}?token=${token}`;

  socket = new WebSocket(wsWithToken);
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
      const data = JSON.parse(event.data);
      const botArray: BotData[] = data.map((attrs: any) => ({
        botId: attrs.botId,
        serverName: attrs.serverName,
        serverIp: attrs.serverIp,
        serverPort: attrs.serverPort,
        running: attrs.running,
        ownerName: attrs.botOwner,
        addedUsers: attrs.addedUsers ?? [],
        ...attrs,
      }));
      onBotsUpdate?.(botArray);
    } catch (err) {
      console.error("Invalid WS message:", err);
    }
  });

  socket.addEventListener("close", () => {
    onSystemStatusChange?.(false);
    attemptReconnect(token);
  });

  socket.addEventListener("error", () => {
    socket?.close();
  });
};

const attemptReconnect = (token: string) => {
  if (!token) {
    return;
  }

  if (!reconnectInterval) {
    reconnectInterval = setInterval(() => {
      initWebSocket(onBotsUpdate!, onSystemStatusChange!, token);
    }, 5000);
  }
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