export interface BotData {
  botId: string;
  serverName: string;
  serverIp: string;
  serverPort: string;
  ownerName: string;
  addedUsers: string[];
  running: boolean;
  isOwner: boolean;
  dc?: {
    serverName: string;
    connected: boolean;
    channelID?: string;
    serverIP?: string;
  }
}

export type LoginApiResult = {
  token: string;
  username: string;
  bots: BotData[];
  permissions: string[];
};

export type TOKEN = string | null;
