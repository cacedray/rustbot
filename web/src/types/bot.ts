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
  isOwner: boolean;
  // Role ACL (friends & roles): may this user flip switches / send chat /
  // edit track groups, and may they start/stop the bot. Cosmetic here — the
  // backend re-checks every call; the UI disables (not hides) off these.
  canInput: boolean;
  canPower: boolean;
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

export interface gcm {
  androidId: string;
  securityToken: string;
}

export interface fcm {
  token: string;
}

export interface fcm_credentials {
  gcm: gcm;
  fcm: fcm;
}

export interface FCMCred {
  fcm_credentials: fcm_credentials;
  expo_push_token: string;
  rustplus_auth_token: string;

}