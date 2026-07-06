import React, { createContext, useContext, useState, useEffect } from "react";
import { loginApi, registerApi } from "../services/authService";
import { closeWebSocket } from "../backendConnection/websocket";
import { BotData, TOKEN } from "../types";

type AuthResult = {
  success: boolean;
  error: string;
};

// Authority that lets a user generate registration tokens / manage onboarding.
const ADMIN_PERMISSION = "generateRegistrationToken";
// Authority for the system admin panel (/admin) — granted via the backend's
// ADMIN_USERS bootstrap.
const SYSTEM_ADMIN_PERMISSION = "admin";

interface AuthContextType {
  isAuthenticated: boolean;
  token: TOKEN;
  user: string | null;
  permissions: string[];
  isAdmin: boolean;
  isSystemAdmin: boolean;
  getBotsFromLogin: () => BotData[];
  login: (userName: string, password: string) => Promise<AuthResult>;
  register: (userName: string, password: string, authCode: string) => Promise<AuthResult>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [isAuthenticated, setAuthenticated] = useState(false);
  const [token, setToken] = useState<TOKEN>(null);
  const [user, setUser] = useState<string | null>(null);
  const [permissions, setPermissions] = useState<string[]>([]);
  const [loginBots, setLoginBots] = useState<BotData[]>([]);


  const login = async (userName: string, password: string): Promise<AuthResult> => {
    const logResult = await loginApi(userName, password);
    if (logResult) {
      setLoginBots(logResult.bots);
      setUser(userName);
      setToken(logResult.token as TOKEN);
      setPermissions(logResult.permissions ?? []);
      setAuthenticated(true);
      localStorage.setItem("authToken", logResult.token);
      localStorage.setItem("userName", userName);
      localStorage.setItem("permissions", JSON.stringify(logResult.permissions ?? []));

      return { success: true, error: "" };
    } else if (logResult === null) {
      return { success: false, error: "api" };
    } else {
      return { success: false, error: "pw" };
    }
  };

  const register = async (userName: string, password: string, authCode: string) => {
    const regResult = await registerApi(userName, password, authCode);
    if (regResult) {
      return { success: true, error: "" };
    } else {
      return { success: false, error: "Registration Error" };
    }
  };

  const logout = () => {
    setToken(null);
    setAuthenticated(false);
    setPermissions([]);
    localStorage.removeItem("authToken");
    localStorage.removeItem("userName")
    localStorage.removeItem("permissions");
    closeWebSocket();
  };

  const getBotsFromLogin = (): BotData[] => {
    return loginBots;
  }

  const isTokenExpired = (token: string): boolean => {
  try {
    const payload = JSON.parse(atob(token.split(".")[1]));
    if (!payload.exp) return true;
    return payload.exp * 1000 < Date.now();
  } catch {
    return true;
  }
};

  useEffect(() => {
    const savedToken = localStorage.getItem("authToken");
    const savedUsername = localStorage.getItem("userName");
    if (!savedUsername || !savedToken || isTokenExpired(savedToken)) {
      logout()
      return;
    }

    setAuthenticated(true);
    setUser(savedUsername);
    setToken(savedToken as TOKEN);
    try {
      setPermissions(JSON.parse(localStorage.getItem("permissions") || "[]"));
    } catch {
      setPermissions([]);
    }

  }, []);

  const isAdmin = permissions.includes(ADMIN_PERMISSION);
  const isSystemAdmin = permissions.includes(SYSTEM_ADMIN_PERMISSION);

  return (
    <AuthContext.Provider value={{ isAuthenticated, token, user, permissions, isAdmin, isSystemAdmin, getBotsFromLogin, login, register, logout }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
};
