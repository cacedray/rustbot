export interface BotData {
  id: string;
  name: string;
  status: boolean;
  ip: string;
  port: string;
  steamId: string;
  token: string;
  ownerName?: string;
  dc?: {
    serverName?: string;
    connected: boolean;
    channelID?: string;
    serverIP?: string;
  }
  whitelisted: string[];
}

let socket: WebSocket | null = null;
let reconnectInterval: NodeJS.Timeout | null = null;

type BotUpdateCallback = (bots: BotData[]) => void;
type SystemStatusCallback = (isOnline: boolean) => void;

let onBotsUpdate: BotUpdateCallback | null = null;
let onSystemStatusChange: SystemStatusCallback | null = null;

export const getToken = () => localStorage.getItem("authToken") || "";
const wsURL = "ws://home.example.net:8080/ws"
const apiURL = "http://home.example.net:8080"
const hook = "http://home.example.net:9000/hooks/startServer"

export const initWebSocket = (onUpdate: BotUpdateCallback, onStatus: SystemStatusCallback) => {
  const token = getToken();
  if (!token) {
    console.warn("No auth token, WebSocket not initialized");
    localStorage.removeItem("authToken");
    localStorage.removeItem("userName")
    window.location.href = "/login";
    return;
  }
  if (socket && socket.readyState === WebSocket.OPEN) return;
  const wsWithToken = `${wsURL}?token=${encodeURIComponent(token)}`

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
        id: attrs.botId,
        name: attrs.servername,
        status: attrs.running,
        ownerName: attrs.botOwner,
        ip : attrs.serverIp,
        whitelisted: attrs.whitelisted ?? [],
        ...attrs,
      }));
      onBotsUpdate?.(botArray);
    } catch (err) {
      console.error("Invalid WS message:", err);
    }
  });

  socket.addEventListener("close", () => {
    onSystemStatusChange?.(false);
    attemptReconnect();
  });

  socket.addEventListener("error", () => {
    socket?.close();
  });
};

const attemptReconnect = () => {
  if (!getToken()) {
    return;
  }

  if (!reconnectInterval) {
    reconnectInterval = setInterval(() => {
      initWebSocket(onBotsUpdate!, onSystemStatusChange!);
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

const apiFetch = async (endpoint: string, options: RequestInit = {}) => {
  const token = getToken();
  const res = await fetch(`${apiURL}/${endpoint}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    },
  });

  if (res.status === 401) {
    localStorage.removeItem("authToken");
    localStorage.removeItem("userName")
    window.location.href = "/login";
  }

  return res;
};

export const sendCommand = async (endpoint: string, payload: any) => {
  try {
    const res = await apiFetch(endpoint, {
      method: "POST",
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
  return sendCommand(`bots/${endpoint}?botId=${bot.id}`,null);
};

export const toggleSystem = async () => {
  try {
    const res = await fetch(hook, {
        method: 'POST',
      });
    return res.ok;
  } catch (err) {
    console.error("toggleSystem failed:", err);
    return false;
  }
};

export const deleteBot = (bot: BotData) => {
  return sendCommand(`bots/delete?botId=${bot.id}`, null);
};

export const initBotData = async (token: string): Promise<BotData[] | null> => {
  try {
    const res = await fetch(`${apiURL}/bots/getAll`, {
      method: "GET",
      headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`
      },
    });
    if (!res.ok) return null;
    
    const data = await res.json();
    const botArray: BotData[] = data.map((attrs: any) => ({
      id: attrs.botId,
      name: attrs.servername,
      status: attrs.running,
      ownerName: attrs.botOwner,
      ip : attrs.serverIp,
      whitelisted: attrs.whitelisted ?? [],
      ...attrs,
    }));

    return botArray;
  }
  catch (err){
    console.error("initBotData failed:", err)
    return null
  }

}