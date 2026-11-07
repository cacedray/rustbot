import { useMemo } from "react";
import { useNavigate } from "react-router-dom";
import RateChip from "../../components/RateChip";
import { fmtDuration, fmtSince, useAdminData } from "./AdminData";
import { CONSOLE_SOURCES } from "./alerts";
import RelayGateCard from "./RelayGateCard";

// Health-first landing screen: status banner → 6 service health cards → 4 stat
// cards → needs-attention + the BM 24h chart → hot bots + merged recent errors.

type CardTone = "ok" | "warn" | "err" | "muted";

interface HealthCard {
  label: string;
  state: string;
  tone: CardTone;
  sub: string;
}

const fmtUptime = (sec: number) => fmtDuration(sec * 1000);

// One error row for the merged all-services list — timestamped, colored by
// severity, tagged with the service it came from.
interface ErrorRow {
  ts: number;
  src: string;
  level: "error" | "warn";
  msg: string;
}

const ERROR_LEVELS = new Set(["error", "crit", "alert", "emerg"]);

const Overview = () => {
  const { overview, runtime, bm, health, consoles, alerts } = useAdminData();
  const navigate = useNavigate();

  const runningBots = runtime?.bots ?? [];
  const totalBots = overview?.bots.length ?? 0;
  const runningCount = overview?.runningCount ?? 0;
  const fullServers = (runtime?.servers ?? []).filter((s) => s.atCeiling).length;
  const trackedTotal = runningBots.reduce((n, b) => n + b.trackedCount, 0);
  const botName = (botId: string) =>
    overview?.bots.find((b) => b.id === botId)?.name || "(unnamed)";

  const worst = alerts[0] ?? null;
  const bannerTone = !worst ? "ok" : worst.severity === "error" ? "err" : "warn";
  const bannerText = !worst
    ? `All quiet: ${runningCount} bots polling, BM upstream ${bm?.breaker.blocked ? "blocked" : "healthy"}, no alerts.`
    : `${alerts.length} open alert${alerts.length === 1 ? "" : "s"} · worst: ${worst.title}.`;

  const healthCards: HealthCard[] = [
    health
      ? { label: "Backend", state: "up", tone: "ok", sub: `up ${fmtUptime(health.uptimeSec)}` }
      : { label: "Backend", state: "unreachable", tone: "err", sub: "no /admin/health answer" },
    runtime
      ? {
          label: "Node-bot",
          state: "up",
          tone: "ok",
          sub: `${runtime.bots.length} bot${runtime.bots.length === 1 ? "" : "s"} running`,
        }
      : { label: "Node-bot", state: "unreachable", tone: "err", sub: "runtime not answering" },
    !bm
      ? { label: "BM Gateway", state: "unreachable", tone: "err", sub: "no /stats answer" }
      : bm.breaker.blocked
        ? {
            label: "BM Gateway",
            state: "blocked",
            tone: "err",
            sub: `${bm.breaker.kind || "blocked"} · breaker open`,
          }
        : {
            label: "BM Gateway",
            state: "ok",
            tone: "ok",
            sub: `${bm.upstreamLastMin} rpm of ${bm.config.maxRpm} · breaker closed`,
          },
    !runtime
      ? { label: "Discord", state: "unknown", tone: "muted", sub: "—" }
      : !runtime.discord.enabled
        ? { label: "Discord", state: "disabled", tone: "muted", sub: "no token configured" }
        : runtime.discord.ready
          ? { label: "Discord", state: "ready", tone: "ok", sub: "bridge + slash cmds" }
          : { label: "Discord", state: "connecting", tone: "warn", sub: "gateway session pending" },
    !runtime
      ? { label: "FCM", state: "unknown", tone: "muted", sub: "—" }
      : runtime.fcmConnections > 0
        ? {
            label: "FCM",
            state: "listening",
            tone: "ok",
            sub: `${runtime.fcmConnections} listener${runtime.fcmConnections === 1 ? "" : "s"} · pairing ready`,
          }
        : { label: "FCM", state: "idle", tone: "muted", sub: "no listeners connected" },
    !health
      ? { label: "MongoDB", state: "unknown", tone: "muted", sub: "—" }
      : health.mongo.ok
        ? {
            label: "MongoDB",
            state: "up",
            tone: "ok",
            sub: health.mongo.dataSizeMb != null ? `${health.mongo.dataSizeMb} MB data` : "ping ok",
          }
        : { label: "MongoDB", state: "down", tone: "err", sub: "ping failed" },
  ];

  const stats = [
    {
      label: "Bots",
      value: overview ? `${runningCount}/${totalBots}` : "—",
      sub: overview ? `${totalBots - runningCount} stopped` : "…",
      tone: "" as const,
      to: "/admin/bots",
    },
    {
      label: "Users",
      value: overview ? String(overview.users.length) : "—",
      sub: overview
        ? `${overview.users.filter((u) => !u.enabled).length} disabled · ${overview.users.filter((u) => u.authorities.includes("admin")).length} admins`
        : "…",
      tone: "" as const,
      to: "/admin/users",
    },
    {
      label: "Game servers",
      value: runtime?.servers ? String(runtime.servers.length) : "—",
      sub: fullServers ? `${fullServers} at slot ceiling` : "none at ceiling",
      tone: fullServers ? ("warn" as const) : ("" as const),
      to: "/admin/servers",
    },
    {
      label: "Tracked players",
      value: runtime ? String(trackedTotal) : "—",
      sub: `across ${runningBots.length} running bots`,
      tone: "" as const,
      to: "/admin/bots",
    },
  ];

  // Top 6 running bots by Rust+ token rate.
  const hotBots = [...runningBots]
    .filter((b) => b.rustplus)
    .sort((a, b) => (b.rustplus?.lastMinTokens ?? 0) - (a.rustplus?.lastMinTokens ?? 0))
    .slice(0, 6);

  // Console error/warn lines from all three tails + the gateway's error ring,
  // merged newest-first. This is a glance, not a log viewer — Consoles is.
  const recentErrors = useMemo<ErrorRow[]>(() => {
    const rows: ErrorRow[] = [];
    for (const src of CONSOLE_SOURCES) {
      for (const l of consoles[src]?.lines ?? []) {
        if (ERROR_LEVELS.has(l.level) || l.level === "warn") {
          rows.push({
            ts: l.ts,
            src,
            level: ERROR_LEVELS.has(l.level) ? "error" : "warn",
            msg: l.text,
          });
        }
      }
    }
    for (const e of bm?.recentErrors ?? []) {
      rows.push({
        ts: e.ts,
        src: "bm",
        level: e.kind === "ip-ban" ? "error" : "warn",
        msg: `${e.kind ?? e.status ?? "?"} · ${e.detail ?? e.path ?? ""}`,
      });
    }
    return rows.sort((a, b) => b.ts - a.ts).slice(0, 8);
  }, [consoles, bm]);

  const bars = bm?.upstreamByHour ?? null;
  const barMax = bars ? Math.max(...bars, 1) : 1;

  return (
    <>
      <button
        className={`admin-banner admin-banner-btn ${bannerTone}`}
        onClick={() => navigate(worst ? worst.to : "/admin/bots")}
      >
        <span>{bannerText}</span>
        <span className="admin-banner-action">{worst ? "review alerts →" : "all systems go"}</span>
      </button>

      <div className="admin-health-grid">
        {healthCards.map((h) => (
          <div key={h.label} className="admin-health-card">
            <div className="admin-hc-label">{h.label}</div>
            <div className={`admin-hc-state ${h.tone}`}>
              <span className="status-dot" />
              {h.state}
            </div>
            <div className="admin-hc-sub" title={h.sub}>
              {h.sub}
            </div>
          </div>
        ))}
      </div>

      <div className="admin-stat-grid">
        {stats.map((s) => (
          <button key={s.label} className="admin-stat-card" onClick={() => navigate(s.to)}>
            <span className="admin-stat-label">{s.label}</span>
            <span className="admin-stat-value">{s.value}</span>
            <span className={`admin-stat-sub ${s.tone}`}>{s.sub}</span>
          </button>
        ))}
      </div>

      {/* The dead switch for every Rust+ relay connection. Up here, not at the
          bottom: when it is tripped, every relay bot is idle. */}
      <RelayGateCard />

      <div className="admin-2col">
        <section className="panel">
          <div className="panel-head">
            <h2 className="panel-title">Needs attention</h2>
            <span className="panel-meta">{alerts.length} open</span>
          </div>
          {alerts.map((a) => (
            <button key={a.id} className="admin-alert-row" onClick={() => navigate(a.to)}>
              <span className={`admin-alert-dot ${a.severity}`} />
              <span className="admin-alert-body">
                <span className="admin-alert-title">{a.title}</span>
                <span className="admin-alert-detail">{a.detail}</span>
              </span>
              <span className="admin-alert-time">{fmtSince(a.since)}</span>
            </button>
          ))}
          {alerts.length === 0 && (
            <p className="empty-note">
              Nothing needs attention — all bots polling, no breaker trips, no console errors.
            </p>
          )}
        </section>

        <section className="panel">
          <div className="panel-head">
            <h2 className="panel-title">BM upstream calls · 24h</h2>
            <span className="panel-meta">
              {bm ? `budget ${bm.config.maxRpm}/min` : "—"}
            </span>
          </div>
          <div className="admin-chart-body">
            {bars ? (
              <>
                <div className="admin-bars">
                  {bars.map((v, i) => (
                    <div
                      key={i}
                      className="admin-bar"
                      title={`${i - 23}h · ${v} calls`}
                      style={{ height: `${Math.round((v / barMax) * 100)}%` }}
                    />
                  ))}
                </div>
                <div className="admin-bars-axis">
                  <span>-24h</span>
                  <span>-12h</span>
                  <span>now</span>
                </div>
                <span className="admin-bars-meta">
                  {bm?.upstreamLastHour ?? 0} calls last hour · breaker{" "}
                  {bm?.breaker.blocked ? "OPEN" : "closed"}
                </span>
              </>
            ) : (
              <p className="empty-note">
                No history yet — the hourly ledger fills in as the gateway makes upstream calls
                (older gateway images don't report it).
              </p>
            )}
          </div>
        </section>
      </div>

      <div className="admin-2col">
        <section className="panel">
          <div className="panel-head">
            <h2 className="panel-title">Hot bots · Rust+ tokens/min</h2>
            <span className="panel-meta">amber ≥70% · red ≥90% of ceiling</span>
          </div>
          <table className="data-table dense">
            <thead>
              <tr>
                <th>bot</th>
                <th>server</th>
                <th className="num">tok/min</th>
                <th className="num">tracked</th>
              </tr>
            </thead>
            <tbody>
              {hotBots.length === 0 && (
                <tr>
                  <td colSpan={4} className="admin-empty">
                    no running bots with API traffic
                  </td>
                </tr>
              )}
              {hotBots.map((b) => (
                <tr key={b.botId}>
                  <td>
                    <button className="link-btn" onClick={() => navigate(`/admin/bots/${b.botId}`)}>
                      {botName(b.botId)}
                    </button>
                  </td>
                  <td className="admin-path">{b.serverName || b.server}</td>
                  <td className="num">{b.rustplus && <RateChip s={b.rustplus} />}</td>
                  <td className="num">{b.trackedCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section className="panel">
          <div className="panel-head">
            <h2 className="panel-title">Recent errors · all services</h2>
            <button className="link-btn admin-head-link" onClick={() => navigate("/admin/console")}>
              open consoles →
            </button>
          </div>
          {recentErrors.length === 0 && (
            <p className="empty-note">No errors or warnings in any service tail. Good.</p>
          )}
          {recentErrors.map((e, i) => (
            <div key={i} className="admin-err-row">
              <span className="admin-err-time">
                {new Date(e.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
              </span>
              <span className="admin-err-src">{e.src}</span>
              <span className={`admin-err-msg ${e.level}`}>{e.msg}</span>
            </div>
          ))}
        </section>
      </div>
    </>
  );
};

export default Overview;
