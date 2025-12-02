import { useState, createContext, useContext } from 'react';
import { BotFormData, BotData, TOKEN, FCMCred } from '../types';
import {
  addBot as addBotService,
  deleteBot as deleteBotService,
  toggleBot as toggleBotService,
  removeUser as removeUserService,
  addUser as addUserService,
  uploadJson as uploadJsonService
} from '../services/botservices';

type BotsContextType = {
  bots: BotData[];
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
};


const BotsContext = createContext<BotsContextType | undefined>(undefined);


type SettingsState = BotData | null;

export const BotsProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [bots, setBots] = useState<BotData[]>([]);
  const [settingsState, setSettingsState] = useState<SettingsState>(null);
  const [systemStatus, setSystemStatus] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const addBot = async (bot: BotFormData, token: TOKEN) => {
    setLoading(true);
    if (!await addBotService(bot, token))setError("Failed to add bot");
    setLoading(false);
  };

  const removeBot = async (id: string, token: TOKEN) => {
    deleteBotService(id, token);
  };

  const toggleBot = async (bot: BotData, token: TOKEN) => {
    toggleBotService(bot.botId, bot.running ? "stop" : "start" , token);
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

  return (
    <BotsContext.Provider value={{
      bots, loading, settingsState, error, systemStatus,
      setSettingsState, addBot, removeBot, toggleBot, setBots, removeUser, addUser, setSystemStatus, uploadJson
    }}>
      {children}
    </BotsContext.Provider>
  );

};

export const useBots = () => {
  const ctx = useContext(BotsContext);
  if (!ctx) throw new Error("useBots must be used within BotsProvider");
  return ctx;
};