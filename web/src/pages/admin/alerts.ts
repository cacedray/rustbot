import {
  AdminOverview,
  BmStats,
  ConsoleSnapshot,
  ConsoleSource,
  RelayGateState,
  RuntimeStats,
} from "../../services/adminService";

// Alert derivation for the admin panel, v1: pure rules over the data the panel
// already polls, no endpoint of its own. Kept as one selector with no React or
// storage in it so the rule set can move server-side unchanged when alerts grow
// Discord propagation (planned).
//
// `id` is the contract: it must be STABLE for a given ongoing condition, because
// the unread bookkeeping (first-seen timestamps in localStorage) is keyed on it.
// A changing id would make the same incident ring the bell every poll.

export type AlertSeverity = "error" | "warn" | "info";

export interface DerivedAlert {
  id: string;
  severity: AlertSeverity;
  title: string;
  detail: string;
  /** In-app route this alert deep-links to. */
  to: string;
}

const RATE_WARN = 0.7;
const RATE_ERR = 0.9;

export const CONSOLE_SOURCES: ConsoleSource[] = ["backend", "node", "web"];

// Console alerts are derived from error LINES actually present in the polled
// tail, inside a one-hour window — NOT from the snapshot's counts, which for
// backend/node are cumulative since process start. Counts-based alerts said
// "4 errors" about errors from hours ago that the console buffer no longer
// even contained, and never cleared. Line-based ones match what opening the
// Consoles screen shows, and age away on their own.
const CONSOLE_ERROR_LEVELS = new Set(["error", "crit", "alert", "emerg"]);
const CONSOLE_ERROR_WINDOW_MS = 60 * 60 * 1000;

export const recentConsoleErrors = (
  snap: ConsoleSnapshot | null | undefined,
  now: number,
) =>
  (snap?.lines ?? []).filter(
    (l) => CONSOLE_ERROR_LEVELS.has(l.level) && now - l.ts <= CONSOLE_ERROR_WINDOW_MS,
  );

export const deriveAlerts = (
  overview: AdminOverview | null,
  runtime: RuntimeStats | null,
  bm: BmStats | null,
  consoles: Partial<Record<ConsoleSource, ConsoleSnapshot | null>>,
  /** breaker.trips at page load — a rise since then is a "recent trip". */
  bmTripsBaseline: number | null,
  now: number,
  /** The Rust+ relay gate; null when the backend does not report it. */
  relayGate: RelayGateState | null = null,
): DerivedAlert[] => {
  const alerts: DerivedAlert[] = [];

  // Tripped = zero requests to companion-rust.facepunch.com from this stack,
  // so every relay bot is idle until someone re-arms it by hand. The id carries
  // `since`, so a second trip after a re-arm rings again.
  if (relayGate?.tripped) {
    alerts.push({
      id: `relay:gate:${relayGate.since ?? "?"}`,
      severity: "error",
      title: "Rust+ relay gate tripped",
      detail: relayGate.reason || "relay bots paused until re-armed",
      to: "/admin",
    });
  }
  const botName = (botId: string) =>
    overview?.bots.find((b) => b.id === botId)?.name || "(unnamed)";

  for (const rt of runtime?.bots ?? []) {
    const running = overview
      ? overview.bots.some((b) => b.id === rt.botId && b.running)
      : true;
    if (running && !rt.wsConnected) {
      alerts.push({
        id: `ws:${rt.botId}`,
        severity: "error",
        title: `${botName(rt.botId)} · Rust+ websocket down`,
        detail: `${rt.serverName || rt.server} · reconnect pending`,
        to: `/admin/bots/${rt.botId}`,
      });
    }
    const api = rt.rustplus;
    if (api && api.bucket.refillPerSec > 0) {
      const ceiling = api.bucket.refillPerSec * 60;
      const pct = api.lastMinTokens / ceiling;
      if (pct >= RATE_WARN) {
        alerts.push({
          // The id carries the tier, not the number: climbing 70→90% is a NEW
          // (unread) alert, but jitter inside a tier stays the same incident.
          id: `rate:${rt.botId}:${pct >= RATE_ERR ? "err" : "warn"}`,
          severity: pct >= RATE_ERR ? "error" : "warn",
          title: `${botName(rt.botId)} · ${api.lastMinTokens}/${ceiling} tokens/min`,
          detail: `${Math.round(pct * 100)}% of the per-player ceiling`,
          to: `/admin/bots/${rt.botId}`,
        });
      }
    }
  }

  for (const s of runtime?.servers ?? []) {
    if (s.atCeiling) {
      alerts.push({
        id: `slots:${s.serverKey}`,
        severity: "warn",
        title: `${s.serverName || s.serverKey} · ${s.connections}/${s.maxConnectionsPerIp} Rust+ slots`,
        detail: "the server refuses another socket from this IP",
        to: "/admin/servers",
      });
    }
  }

  if (bm?.breaker.blocked) {
    const until = bm.breaker.until ? new Date(bm.breaker.until).toLocaleTimeString() : "config";
    alerts.push({
      id: "bm:blocked",
      severity: "error",
      title: `bm-gateway blocked (${bm.breaker.kind || "unknown"})`,
      detail: bm.breaker.detail || `breaker open until ${until}`,
      to: "/admin/bm",
    });
  } else if (bm && bmTripsBaseline != null && bm.breaker.trips > bmTripsBaseline) {
    alerts.push({
      id: `bm:trip:${bm.breaker.trips}`,
      severity: "warn",
      title: "bm-gateway breaker tripped",
      detail: `${bm.breaker.trips} trips since gateway start · recovered`,
      to: "/admin/bm",
    });
  }

  for (const source of CONSOLE_SOURCES) {
    const errs = recentConsoleErrors(consoles[source], now);
    if (errs.length > 0) {
      const newest = Math.max(...errs.map((l) => l.ts));
      alerts.push({
        id: `console:${source}`,
        severity: "info",
        title: `${source} console · ${errs.length} error${errs.length === 1 ? "" : "s"} in the last hour`,
        detail: `newest ${new Date(newest).toLocaleTimeString()}`,
        to: "/admin/console",
      });
    }
  }

  const order: Record<AlertSeverity, number> = { error: 0, warn: 1, info: 2 };
  return alerts.sort((a, b) => order[a.severity] - order[b.severity]);
};
