import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useAuth } from "../../context/AuthContext";
import {
  AdminOverview,
  BmStats,
  ConsoleSnapshot,
  ConsoleSource,
  HealthSnapshot,
  RelayGateState,
  RuntimeStats,
  getAdminBm,
  getAdminConsole,
  getAdminHealth,
  getAdminOverview,
  getAdminRelayGate,
  getAdminRuntime,
} from "../../services/adminService";
import { CONSOLE_SOURCES, DerivedAlert, deriveAlerts } from "./alerts";

// One poll cycle for the whole admin panel. The layout mounts this provider;
// the sidebar metas, the alerts dropdown and every screen read the same
// snapshot, so a number never disagrees with the alert derived from it.
//
// The consoles here are the SHALLOW read (counts + a short tail) that feeds the
// sidebar badge, the alerts and the overview's merged error list — the Consoles
// screen keeps its own faster, deeper poll like it always had.

export const POLL_MS = 10000;
const CONSOLE_TAIL_LINES = 100;

// Unread bookkeeping (localStorage): when each alert id was FIRST seen, and
// when "Mark all read" was last pressed. An alert is unread while its
// first-seen stamp is newer than the mark — so a condition that clears and
// later returns rings again, while a reload changes nothing.
const SEEN_KEY = "rustbot.admin.alertSeen";
const READ_KEY = "rustbot.admin.alertRead";

const readJson = <T,>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
};

const writeJson = (key: string, value: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode — unread state just won't persist */
  }
};

export interface TimedAlert extends DerivedAlert {
  /** When this panel first observed the condition (epoch ms). */
  since: number;
  unread: boolean;
}

export type ConsoleSnaps = Partial<Record<ConsoleSource, ConsoleSnapshot | null>>;

interface AdminDataValue {
  overview: AdminOverview | null;
  runtime: RuntimeStats | null;
  bm: BmStats | null;
  health: HealthSnapshot | null;
  /** The Rust+ relay gate (backend's persisted state). null = not reported. */
  relayGate: RelayGateState | null;
  consoles: ConsoleSnaps;
  lastRefresh: number | null;
  refresh: () => Promise<void>;
  alerts: TimedAlert[];
  unreadCount: number;
  markAllRead: () => void;
}

const AdminDataContext = createContext<AdminDataValue | null>(null);

export const AdminDataProvider = ({ children }: { children: React.ReactNode }) => {
  const { token } = useAuth();
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [runtime, setRuntime] = useState<RuntimeStats | null>(null);
  const [bm, setBm] = useState<BmStats | null>(null);
  const [health, setHealth] = useState<HealthSnapshot | null>(null);
  const [relayGate, setRelayGate] = useState<RelayGateState | null>(null);
  const [consoles, setConsoles] = useState<ConsoleSnaps>({});
  const [lastRefresh, setLastRefresh] = useState<number | null>(null);
  // Bumped by markAllRead so the alert list recomputes without a new poll.
  const [readStamp, setReadStamp] = useState(() => readJson<number>(READ_KEY, 0));
  // breaker.trips when this panel session first saw the gateway — a rise since
  // then surfaces as the "recent trip" alert.
  const tripsBaseline = useRef<number | null>(null);

  const refresh = useCallback(async () => {
    const [o, r, b, h, g, ...snaps] = await Promise.all([
      getAdminOverview(token),
      getAdminRuntime(token),
      getAdminBm(token),
      getAdminHealth(token),
      getAdminRelayGate(token),
      ...CONSOLE_SOURCES.map((s) => getAdminConsole(s, token, CONSOLE_TAIL_LINES)),
    ]);
    setOverview(o);
    setRuntime(r);
    setBm(b);
    setHealth(h);
    setRelayGate(g);
    const bySource: ConsoleSnaps = {};
    CONSOLE_SOURCES.forEach((s, i) => (bySource[s] = snaps[i]));
    setConsoles(bySource);
    if (b && tripsBaseline.current === null) tripsBaseline.current = b.breaker.trips;
    setLastRefresh(Date.now());
  }, [token]);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const alerts = useMemo<TimedAlert[]>(() => {
    const now = Date.now();
    const derived = deriveAlerts(
      overview,
      runtime,
      bm,
      consoles,
      tripsBaseline.current,
      now,
      relayGate,
    );
    const seen = readJson<Record<string, number>>(SEEN_KEY, {});
    const next: Record<string, number> = {};
    const timed = derived.map((a) => {
      const since = seen[a.id] ?? now;
      next[a.id] = since;
      return { ...a, since, unread: since > readStamp };
    });
    // Ids no longer alerting drop out of the store, so the same condition
    // returning later counts as new — that's the behavior we want.
    writeJson(SEEN_KEY, next);
    return timed;
  }, [overview, runtime, bm, consoles, readStamp, relayGate]);

  const markAllRead = useCallback(() => {
    const now = Date.now();
    writeJson(READ_KEY, now);
    setReadStamp(now);
  }, []);

  const value = useMemo<AdminDataValue>(
    () => ({
      overview,
      runtime,
      bm,
      health,
      relayGate,
      consoles,
      lastRefresh,
      refresh,
      alerts,
      unreadCount: alerts.filter((a) => a.unread).length,
      markAllRead,
    }),
    [overview, runtime, bm, health, relayGate, consoles, lastRefresh, refresh, alerts, markAllRead],
  );

  return <AdminDataContext.Provider value={value}>{children}</AdminDataContext.Provider>;
};

export const useAdminData = (): AdminDataValue => {
  const ctx = useContext(AdminDataContext);
  if (!ctx) throw new Error("useAdminData outside AdminDataProvider");
  return ctx;
};

// Shared formatting helpers for the admin screens.

export const fmtTime = (ts?: number | null) => (ts ? new Date(ts).toLocaleTimeString() : "—");

/** "3m" / "2h 10m" / "5d 3h" — durations for chips and alert rows. */
export const fmtDuration = (ms: number): string => {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60 ? `${m % 60}m` : ""}`.trim();
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24 ? `${h % 24}h` : ""}`.trim();
};

export const fmtSince = (since: number) => fmtDuration(Date.now() - since);
