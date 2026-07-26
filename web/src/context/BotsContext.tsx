import { useState, useCallback, createContext, useContext } from 'react';
import { BotFormData, BotData, TOKEN } from '../types';
import ConfirmDialog from '../components/ConfirmDialog';
import {
  addBot as addBotService,
  deleteBot as deleteBotService,
  toggleBot as toggleBotService,
  removeUser as removeUserService,
  addUser as addUserService,
  uploadJson as uploadJsonService,
  savedJson as savedJsonService,
  startListen as startListenService,
  getFcmState as getFcmStateService,
  type CredentialStatus
} from '../services/botservices';

type BotsContextType = {
  bots: BotData[];
  /** Has a server list arrived at all yet? "[]" means empty, not "not asked". */
  botsLoaded: boolean;
  /** Adopt a fresh list (websocket push / login payload) and mark it loaded. */
  applyBotList: (bots: BotData[]) => void;
  loading: boolean;
  settingsState: SettingsState;
  error: string | null;
  systemStatus: boolean;
  setSettingsState: React.Dispatch<React.SetStateAction<SettingsState>>;
  addBot: (bot: BotFormData, token: TOKEN) => Promise<void>;
  removeBot: (id: string, token: TOKEN) => Promise<void>;
  toggleBot: (bot: BotData, token: TOKEN) => Promise<void>;
  setBots: React.Dispatch<React.SetStateAction<BotData[]>>;
  removeUser: (botId: string, username: string, token: TOKEN) => Promise<void>;
  addUser: (botId: string, username: string, token: TOKEN) => Promise<void>;
  setSystemStatus: React.Dispatch<React.SetStateAction<boolean>>;
  uploadJson: (jsonData: string, token: TOKEN) => Promise<void>;
  savedJson: (token: TOKEN) => Promise<CredentialStatus>;
  startListen: (token: TOKEN) => Promise<boolean>;
  getFcmState: (token: TOKEN) => Promise<boolean>;
};


const BotsContext = createContext<BotsContextType | undefined>(undefined);


type SettingsState = BotData | null;

export const BotsProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [bots, setBots] = useState<BotData[]>([]);
  const [botsLoaded, setBotsLoaded] = useState<boolean>(false);
  const [settingsState, setSettingsState] = useState<SettingsState>(null);
  const [systemStatus, setSystemStatus] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  // A refused bot start (409 + reason, e.g. the one-Rustbot-per-team rule).
  // Rendered here in the provider so BOTH toggle surfaces (dashboard table and
  // live-view header) get the dialog without wiring it up themselves.
  const [startRefusal, setStartRefusal] = useState<string | null>(null);

  // The list lives here, above the router, so it survives page navigation —
  // pages read it, they don't re-seed it. Stable identity: it is handed to
  // initWebSocket, which adopts the newest callback on every call.
  const applyBotList = useCallback((list: BotData[]) => {
    setBots(list);
    setBotsLoaded(true);
  }, []);

  const addBot = async (bot: BotFormData, token: TOKEN) => {
    setLoading(true);
    if (!await addBotService(bot, token))setError("Failed to add bot");
    setLoading(false);
  };

  const removeBot = async (id: string, token: TOKEN) => {
    deleteBotService(id, token);
  };

  const toggleBot = async (bot: BotData, token: TOKEN) => {
    const result = await toggleBotService(bot.botId, bot.running ? "stop" : "start", token);
    if (!result.ok) {
      // A 409 explains itself (one-Rustbot-per-team); anything else stays the
      // old silent no-op — the switch simply doesn't flip.
      if (result.refusal) setStartRefusal(result.refusal);
      return;
    }
    // Reflect the confirmed action immediately instead of waiting for the
    // websocket push (which can lag or, on a silently-dead socket, never come).
    // The next push still wins and corrects if reality differs.
    setBots(prev =>
      prev.map(b => (b.botId === bot.botId ? { ...b, running: !bot.running } : b)),
    );
  };

  const removeUser = async (botId: string, username: string, token: TOKEN) => {
    removeUserService(botId, username, token);
  };

  const addUser = async (botId: string, username: string, token: TOKEN) => {
    addUserService(botId, username, token);
  };

  const uploadJson = async (jsonData: string, token: TOKEN) => {
    uploadJsonService(jsonData, token);
  }

  const savedJson = async (token: TOKEN) => {
    return savedJsonService(token);
  };

  const startListen = async (token: TOKEN) => {
    return startListenService(token);
  }

  const getFcmState = async (token: TOKEN) => {
    return getFcmStateService(token);
  }

  return (
    <BotsContext.Provider value={{
      bots, botsLoaded, applyBotList, loading, settingsState, error, systemStatus,
      setSettingsState, addBot, removeBot, toggleBot, setBots, removeUser, addUser, setSystemStatus, uploadJson, savedJson, startListen, getFcmState
    }}>
      {children}
      {startRefusal && (
        <ConfirmDialog
          title="Bot not started"
          detail={startRefusal}
          confirmLabel="OK"
          onConfirm={() => setStartRefusal(null)}
          onCancel={() => setStartRefusal(null)}
        />
      )}
    </BotsContext.Provider>
  );

};

export const useBots = () => {
  const ctx = useContext(BotsContext);
  if (!ctx) throw new Error("useBots must be used within BotsProvider");
  return ctx;
};