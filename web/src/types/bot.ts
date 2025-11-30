export interface validationResult {
  isValid: boolean;
  invalidFields: string[];
}

export interface BotFormData {
  ip: string;
  port: string;
  steam: string;
  token: string;
}

export interface BotData {
    botId: string;
    serverName: string;
    serverIp: string;
    serverPort: string;
    ownerName: string;
    addedUsers: string[];
    running: boolean;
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
};

export type TOKEN = string | null;