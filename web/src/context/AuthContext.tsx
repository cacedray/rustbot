import React, { createContext, useContext, useState, useEffect } from "react";
import { loginApi, logoutApi, registerApi } from "../services/authService";
import { closeWebSocket } from "../backendConnection/websocket";
import { SESSION_EXPIRED_EVENT } from "../services/session";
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
  /** True until the saved session has been read back from localStorage.
   *  Guards routing: without it a reload renders one frame as "logged out"
   *  and ProtectedRoute bounces the deep link (see components/ProtectedRoute). */
  restoring: boolean;
  token: TOKEN;
  user: string | null;
  permissions: string[];
  isAdmin: boolean;
  isSystemAdmin: boolean;
  getBotsFromLogin: () => BotData[];
  login: (userName: string, password: string) => Promise<AuthResult>;
  /** Store a ready-made session (the Steam flow ends with a LoginResponse,
   *  not a username/password pair). Same storage as login(). */
  adoptSession: (result: import("../types").LoginApiResult) => void;
  register: (userName: string, password: string, authCode: string) => Promise<AuthResult>;
  logout: () => void;
  /** Drop this browser's session WITHOUT calling the backend. For the case where
   *  the account no longer exists (self-deletion), so logout()'s revoke call
   *  can't 401 against a user that is gone. */
  clearLocalSession: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [isAuthenticated, setAuthenticated] = useState(false);
  const [restoring, setRestoring] = useState(true);
  const [token, setToken] = useState<TOKEN>(null);
  const [user, setUser] = useState<string | null>(null);
  const [permissions, setPermissions] = useState<string[]>([]);
  const [loginBots, setLoginBots] = useState<BotData[]>([]);


  // One place a session gets stored, whether it came from a password login or
  // from the Steam flow (which ends with the same LoginResponse payload).
  const adoptSession = (result: { token: string; username: string; bots: BotData[]; permissions?: string[] }) => {
    setLoginBots(result.bots);
    setUser(result.username);
    setToken(result.token as TOKEN);
    setPermissions(result.permissions ?? []);
    setAuthenticated(true);
    localStorage.setItem("authToken", result.token);
    localStorage.setItem("userName", result.username);
    localStorage.setItem("permissions", JSON.stringify(result.permissions ?? []));
  };

  const login = async (userName: string, password: string): Promise<AuthResult> => {
    const logResult = await loginApi(userName, password);
    if (logResult === "badcreds") return { success: false, error: "pw" };
    if (logResult === "locked") return { success: false, error: "locked" };
    if (logResult === null) return { success: false, error: "api" };
    adoptSession({ ...logResult, username: logResult.username ?? userName });
    return { success: true, error: "" };
  };

  const register = async (userName: string, password: string, authCode: string) => {
    const regResult = await registerApi(userName, password, authCode);
    // Say WHY it failed — "Registration Error" for a spent code sent people
    // round the loop again, spending another code each time.
    return regResult.ok
      ? { success: true, error: "" }
      : { success: false, error: regResult.error };
  };

  // Drop everything this browser holds. Split out from logout() because session
  // restore also needs it — and a restore that finds an already-expired token
  // must not fire a revoke call that can only ever 401.
  const clearLocalSession = () => {
    setToken(null);
    setAuthenticated(false);
    setPermissions([]);
    localStorage.removeItem("authToken");
    localStorage.removeItem("userName")
    localStorage.removeItem("permissions");
    closeWebSocket();
  };

  // Local state goes first and unconditionally: pressing "log out" must log you
  // out even with no network. The revoke is then best-effort, and is what makes
  // the token dead everywhere rather than just forgotten here.
  const logout = () => {
    const revoked = localStorage.getItem("authToken");
    clearLocalSession();
    void logoutApi(revoked);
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

  // Restore the session BEFORE anything routes. Nothing that depends on
  // isAuthenticated may render until restoring flips false, or a reload on
  // /servers/:id or /admin is judged logged-out and redirected away.
  useEffect(() => {
    const savedToken = localStorage.getItem("authToken");
    const savedUsername = localStorage.getItem("userName");
    if (!savedUsername || !savedToken || isTokenExpired(savedToken)) {
      clearLocalSession()
      setRestoring(false);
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
    setRestoring(false);

  }, []);

  // Any service call answering 401 means this token is dead (expired, revoked,
  // account disabled). Drop the local session so ProtectedRoute lands the user
  // on the login page — before this the app just sat on a spinner forever.
  // No logout() here: a revoke call with a dead token could only ever 401 again.
  useEffect(() => {
    const onExpired = () => clearLocalSession();
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, []);

  const isSystemAdmin = permissions.includes(SYSTEM_ADMIN_PERMISSION);
  // The system admin implicitly holds the onboarding permission — matches
  // AuthUtils.hasAuthOrAdmin on the backend. Keeping these two grants separate
  // is what hid auth-code creation from the admin panel: the only account with
  // "admin" never had the older "generateRegistrationToken" grant.
  const isAdmin = isSystemAdmin || permissions.includes(ADMIN_PERMISSION);

  return (
    <AuthContext.Provider value={{ isAuthenticated, restoring, token, user, permissions, isAdmin, isSystemAdmin, getBotsFromLogin, login, adoptSession, register, logout, clearLocalSession }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
};
