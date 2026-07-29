import React, { createContext, useContext, useState, useEffect, useRef } from "react";
import { loginApi, logoutApi, permissionsApi, refreshApi, registerApi } from "../services/authService";
import { closeWebSocket } from "../backendConnection/websocket";
import { SESSION_EXPIRED_EVENT } from "../services/session";
import { BotData, TOKEN } from "../types";

type AuthResult = {
  success: boolean;
  error: string;
};

// Authority that lets a user mint one-time invite codes.
const INVITE_PERMISSION = "generateRegistrationToken";
// Authority for the system admin panel (/admin) — granted via ADMIN_USERS at
// boot, or by the owner from the panel's own Users table.
const SYSTEM_ADMIN_PERMISSION = "admin";
// The tier above admin: the only one that may change anyone's authorities.
// Comes from OWNER_USERS in the deployment and has no API path, so admin does
// NOT imply it — see the backend's Authorities.
const OWNER_PERMISSION = "owner";

// Permissions are read back from the server this often at most, so a focus-heavy
// alt-tab session doesn't turn into a request per switch.
const PERMISSION_SYNC_MS = 60 * 1000;

// --- Rolling session ---------------------------------------------------------
// Tokens are a fixed 24h with no refresh-token rotation, so anyone who did not
// happen to open the dashboard within a day was logged out — and for a Steam
// account "log in again" is a full OpenID round trip, not a saved password.
// Opening the app slides the token forward, so the rule becomes "use it once a
// day and you stay signed in". Revocation is unaffected: the backend refuses to
// refresh a token whose version was bumped or whose account was disabled.
//
// Not on EVERY load: a reload two minutes later would spend a request for one
// minute of extra life. Only a token that has already been carried for a while
// is worth replacing.
const REFRESH_AFTER_MS = 60 * 60 * 1000;
// A tab left open for days never remounts, so it re-checks on its own clock.
const REFRESH_CHECK_MS = 30 * 60 * 1000;

const tokenIssuedAt = (token: string): number | null => {
  try {
    const payload = JSON.parse(atob(token.split(".")[1]));
    return typeof payload.iat === "number" ? payload.iat * 1000 : null;
  } catch {
    return null;
  }
};

interface AuthContextType {
  isAuthenticated: boolean;
  /** True until the saved session has been read back from localStorage.
   *  Guards routing: without it a reload renders one frame as "logged out"
   *  and ProtectedRoute bounces the deep link (see components/ProtectedRoute). */
  restoring: boolean;
  token: TOKEN;
  user: string | null;
  permissions: string[];
  /** May mint invite codes — either directly, or via admin, which covers it. */
  canInvite: boolean;
  isSystemAdmin: boolean;
  /** May change other accounts' authorities. Nobody else can, admins included. */
  isOwner: boolean;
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

  // Exchange the stored token for a fresh 24h one. Reads localStorage rather
  // than state so the interval and visibility handlers below can't act on a
  // stale closure. Deliberately does NOT touch loginBots: that list is only a
  // seed for the dashboard's first paint, and overwriting it out of band is how
  // the dashboard used to blank itself.
  const refreshInFlight = useRef(false);
  const lastPermissionSync = useRef(0);
  const slideSession = async (force = false) => {
    const current = localStorage.getItem("authToken");
    if (!current || refreshInFlight.current) return;
    // Already dead: the 401 path owns that case, and a refresh could only 401.
    if (isTokenExpired(current)) return;
    const issued = tokenIssuedAt(current);
    if (!force && issued !== null && Date.now() - issued < REFRESH_AFTER_MS) return;

    refreshInFlight.current = true;
    try {
      const result = await refreshApi(current);
      // "expired" = revoked/disabled/deleted account. Anything else falsy is a
      // network problem, and the token we hold is still perfectly good.
      if (result === "expired") {
        clearLocalSession();
        return;
      }
      if (!result) return;
      setToken(result.token as TOKEN);
      setPermissions(result.permissions ?? []);
      localStorage.setItem("authToken", result.token);
      localStorage.setItem("permissions", JSON.stringify(result.permissions ?? []));
      // These came from the server just now — no need for the sync to ask again.
      lastPermissionSync.current = Date.now();
    } finally {
      refreshInFlight.current = false;
    }
  };

  // Re-read the authorities the server actually holds for this account.
  //
  // Everything the UI gates on comes out of a localStorage snapshot taken at
  // login, so before this a role granted to somebody already signed in stayed
  // invisible to them until their token happened to roll — up to a full day —
  // and a revoked one kept offering controls the backend was already refusing.
  // Neither is acceptable once roles are handed out from a panel rather than by
  // editing the database, so this runs on every load and on tab focus.
  //
  // Cosmetic only: nothing is enforced from this list, on either side. The
  // backend re-reads the real authorities from Mongo on every single request.
  const syncPermissions = async (force = false) => {
    const current = localStorage.getItem("authToken");
    if (!current) return;
    if (!force && Date.now() - lastPermissionSync.current < PERMISSION_SYNC_MS) return;
    lastPermissionSync.current = Date.now();
    const fresh = await permissionsApi(current);
    // null is "couldn't ask" (offline, backend down, session ended). Keeping what
    // we have beats blanking someone's menus over a dropped request; the 401 path
    // is what ends a session.
    if (!fresh) return;
    setPermissions(fresh);
    localStorage.setItem("permissions", JSON.stringify(fresh));
  };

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
    // The whole point of the rolling session: opening the app is what keeps it
    // alive. Fire-and-forget — nothing here blocks the first render.
    void slideSession();
    // Unconditional, unlike slideSession: a token minted 5 minutes ago is fine
    // as a token and can still carry a stale permission list.
    void syncPermissions(true);

  }, []);

  // Long-lived tabs: a dashboard left open over a weekend never remounts, so
  // the periodic check is what carries it. The visibility/focus hooks cover the
  // laptop-lid case, where timers are throttled or suspended entirely and the
  // token can be hours past due the moment the machine wakes.
  useEffect(() => {
    const tick = () => {
      void slideSession();
      void syncPermissions();
    };
    const timer = setInterval(tick, REFRESH_CHECK_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", tick);
    };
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

  // Exactly the backend's gate on /admin/** — hasAuthority("admin"), and owner
  // does not stand in for it. The bootstrap grants both together, so an owner
  // always has this; deriving it from ownership instead would show the panel to
  // someone the API would then 403 on every call.
  const isSystemAdmin = permissions.includes(SYSTEM_ADMIN_PERMISSION);
  const isOwner = permissions.includes(OWNER_PERMISSION);
  // The system admin implicitly holds every operator permission — matches
  // AuthUtils.hasAuthOrAdmin on the backend. Keeping these two grants separate
  // is what hid auth-code creation from the admin panel: the only account with
  // "admin" never had the older "generateRegistrationToken" grant.
  const canInvite = isSystemAdmin || permissions.includes(INVITE_PERMISSION);

  return (
    <AuthContext.Provider value={{ isAuthenticated, restoring, token, user, permissions, canInvite, isSystemAdmin, isOwner, getBotsFromLogin, login, adoptSession, register, logout, clearLocalSession }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
};
