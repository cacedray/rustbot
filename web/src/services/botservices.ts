export interface BotData {
  botname: string;
  name: string;
  status: boolean;
  ip: string;
  port: string;
  steamId: string;
  token: string;
  ownerName?: string;
}

let socket: WebSocket | null = null;
let reconnectInterval: NodeJS.Timeout | null = null;

type BotUpdateCallback = (bots: BotData[]) => void;
type SystemStatusCallback = (isOnline: boolean) => void;

let onBotsUpdate: BotUpdateCallback | null = null;
let onSystemStatusChange: SystemStatusCallback | null = null;

export const initWebSocket = (url: string, onUpdate: BotUpdateCallback, onStatus: SystemStatusCallback) => {
  if (socket && socket.readyState === WebSocket.OPEN) return;

  socket = new WebSocket(url);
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
      const botEntries = Object.entries(data);
      const botArray: BotData[] = botEntries.map(([botname, attrs]: any) => ({
        botname,
        name: botname,
        status: attrs.running,
        ownerName: "Unknown",
        ...attrs,
      }));
      onBotsUpdate?.(botArray);
    } catch (err) {
      console.error("Invalid WS message:", err);
    }
  });

  socket.addEventListener("close", () => {
    onSystemStatusChange?.(false);
    attemptReconnect(url);
  });

  socket.addEventListener("error", () => {
    socket?.close();
  });
};

const attemptReconnect = (url: string) => {
  if (!reconnectInterval) {
    reconnectInterval = setInterval(() => {
      initWebSocket(url, onBotsUpdate!, onSystemStatusChange!);
    }, 5000);
  }
};

export const closeWebSocket = () => {
  socket?.close();
  if (reconnectInterval) clearInterval(reconnectInterval);
};

export const sendCommand = async (endpoint: string, payload: any) => {
  try {
    const link = `http://home.example.net:2266/bots/${endpoint}`;
    const res = await fetch(link, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return res.ok;
  } catch (err) {
    console.error("sendCommand failed:", err);
    return false;
  }
};

export const toggleBot = (bot: BotData) => {
  const endpoint = bot.status ? "stop" : "start";
  return sendCommand(endpoint, { botId: bot.botname });
};

export const toggleSystem = async () => {
  try {
    const response = await fetch("http://home.example.net:9000/hooks/startServer", { method: "POST" });
    if (!response.ok) return false;
    return true;
  } catch (err) {
    console.error("toggleSystem failed:", err);
    return false;
  }
};

export const deleteBot = (bot: BotData) => {
  return sendCommand("delete", { botId: bot.botname });
};