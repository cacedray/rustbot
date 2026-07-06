import { useEffect, useMemo, useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import {
  AdminOverview,
  BmStats,
  RuntimeStats,
  adminToggleBot,
  getAdminBm,
  getAdminOverview,
  getAdminRuntime,
} from "../services/adminService";
import rustLogo from "../assets/rust.jpg";

const POLL_MS = 10000;

const fmtTime = (ts?: number | null) => (ts ? new Date(ts).toLocaleTimeString() : "—");
const fmtUntil = (ts?: number | null) =>
  ts ? new Date(ts).toLocaleString() : "no expiry (config)";

// The BM gateway banner: what is this host doing to BattleMetrics right now?
const BmBanner = ({ bm }: { bm: BmStats | null }) => {
  if (!bm) return <div className="admin-banner warn">bm-gateway unreachable</div>;
  const b = bm.breaker;
  if (!b.blocked)
    return (
      <div className="admin-banner ok">
        BattleMetrics upstream healthy — {bm.upstreamLastMin}/{bm.config.maxRpm} req in the
        last minute, {bm.upstreamLastHour} in the last hour
      </div>
    );
  const label =
    b.kind === "ip-ban"
      ? `IP-BANNED by BattleMetrics until ${fmtUntil(b.until)}`
      : b.kind === "disabled"
        ? "Gateway disabled by config (BM_DISABLED) — zero upstream calls"
        : b.kind === "no-token"
          ? "No BattleMetrics token configured — zero upstream calls"
          : `Blocked (${b.kind}) until ${fmtUntil(b.until)}`;
  const cls = b.kind === "ip-ban" ? "err" : "warn";
  return (
    <div className={`admin-banner ${cls}`}>
      {label}
      {b.detail ? ` — ${b.detail}` : ""}
    </div>
  );
};

const Admin = () => {
  const { token, isSystemAdmin, user } = useAuth();
  const navigate = useNavigate();
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [runtime, setRuntime] = useState<RuntimeStats | null>(null);
  const [bm, setBm] = useState<BmStats | null>(null);
  const [lastRefresh, setLastRefresh] = useState<number | null>(null);
  const [busyBot, setBusyBot] = useState<string | null>(null);

  const refresh = async () => {
    const [o, r, b] = await Promise.all([
      getAdminOverview(token),
      getAdminRuntime(token),
      getAdminBm(token),
    ]);
    setOverview(o);
    setRuntime(r);
    setBm(b);
    setLastRefresh(Date.now());
  };

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, POLL_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // node-bot runtime info per botId (ws state, BM listening) merged into the bot rows.
  const runtimeByBot = useMemo(() => {
    const map = new Map<string, RuntimeStats["bots"][number]>();
    runtime?.bots.forEach((b) => map.set(b.botId, b));
    return map;
  }, [runtime]);

  if (!isSystemAdmin) return <Navigate to="/dashboard" replace />;

  const toggle = async (botId: string, action: "start" | "stop") => {
    setBusyBot(botId);
    await adminToggleBot(botId, action, token);
    await refresh();
    setBusyBot(null);
  };

  const counters = bm ? Object.entries(bm.counters) : [];

  return (
    <div className="content">
      <div id="dashboard-header">
        <div id="login-header">
          <img id="dashboard-img" src={rustLogo} alt="" />
          <p className="rustFont">ADMIN</p>
        </div>
        <div className="admin-refresh">
          {lastRefresh ? `updated ${fmtTime(lastRefresh)}` : "loading…"}
        </div>
        <div className="user-controll">
          <h2>{user}</h2>
          <button onClick={() => navigate("/dashboard")}>Back to Dashboard</button>
        </div>
      </div>

      {/* ---- BattleMetrics gateway ---- */}
      <div className="admin-panel">
        <h3>BattleMetrics gateway</h3>
        <BmBanner bm={bm} />
        {bm && (
          <>
            <div className="admin-chips">
              <span className="admin-chip">budget {bm.config.maxRpm}/min (burst {bm.config.burst})</span>
              <span className="admin-chip">last min: {bm.upstreamLastMin}</span>
              <span className="admin-chip">last hour: {bm.upstreamLastHour}</span>
              <span className="admin-chip">
                cache {bm.cache.hits}/{bm.cache.hits + bm.cache.misses} hits ({bm.cache.size} entries)
              </span>
              <span className="admin-chip">
                queued: {bm.limiter.queued.interactive + bm.limiter.queued.background}
              </span>
              <span className="admin-chip">breaker trips: {bm.breaker.trips}</span>
              <span className="admin-chip">token: {bm.config.hasToken ? "set" : "MISSING"}</span>
              <span className="admin-chip">up {Math.floor(bm.uptimeSec / 3600)}h {Math.floor((bm.uptimeSec % 3600) / 60)}m</span>
            </div>
            <div className="admin-tables">
              <div>
                <h4>Per endpoint</h4>
                <table className="bot-table admin-table">
                  <thead>
                    <tr><th>endpoint</th><th>1m</th><th>1h</th><th>total</th><th>cache</th><th>blocked</th><th>errors</th></tr>
                  </thead>
                  <tbody>
                    {counters.length === 0 && (
                      <tr><td colSpan={7}>no traffic yet</td></tr>
                    )}
                    {counters.map(([family, c]) => (
                      <tr key={family}>
                        <td>{family}</td>
                        <td>{c.upstreamLastMin}</td>
                        <td>{c.upstreamLastHour}</td>
                        <td>{c.upstreamTotal}</td>
                        <td>{c.cacheHits}</td>
                        <td>{c.blocked}</td>
                        <td>{c.errors}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div>
                <h4>Recent upstream calls</h4>
                <table className="bot-table admin-table">
                  <thead>
                    <tr><th>time</th><th>path</th><th>status</th><th>ms</th></tr>
                  </thead>
                  <tbody>
                    {bm.recentCalls.length === 0 && (
                      <tr><td colSpan={4}>none — nothing has left for BattleMetrics</td></tr>
                    )}
                    {bm.recentCalls.slice(0, 10).map((c, i) => (
                      <tr key={i}>
                        <td>{fmtTime(c.ts)}</td>
                        <td className="admin-path">{c.path}</td>
                        <td>{c.status}</td>
                        <td>{c.ms}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {bm.recentErrors.length > 0 && (
                  <>
                    <h4>Recent errors</h4>
                    <table className="bot-table admin-table">
                      <thead>
                        <tr><th>time</th><th>kind</th><th>detail</th></tr>
                      </thead>
                      <tbody>
                        {bm.recentErrors.slice(0, 5).map((e, i) => (
                          <tr key={i}>
                            <td>{fmtTime(e.ts)}</td>
                            <td>{e.kind ?? e.status ?? "?"}</td>
                            <td className="admin-path">{e.detail}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </>
                )}
              </div>
            </div>
          </>
        )}
      </div>

      {/* ---- Bots ---- */}
      <div className="admin-panel">
        <h3>
          Bots {overview ? `(${overview.runningCount} running / ${overview.bots.length} total)` : ""}
        </h3>
        {!overview ? (
          <p>Backend overview unavailable.</p>
        ) : (
          <table className="bot-table admin-table">
            <thead>
              <tr>
                <th>server</th><th>owner</th><th>address</th><th>state</th><th>ws</th>
                <th>discord</th><th>BM listening</th><th>tracked</th><th>shared</th><th></th>
              </tr>
            </thead>
            <tbody>
              {overview.bots.map((bot) => {
                const rt = runtimeByBot.get(bot.id);
                return (
                  <tr key={bot.id} className={`bot-row ${bot.running ? "on" : "off"}`}>
                    <td>{bot.name || "(unnamed)"}</td>
                    <td>{bot.ownerName}</td>
                    <td>{bot.ip}:{bot.port}</td>
                    <td>{bot.running ? "running" : "stopped"}</td>
                    <td>{rt ? (rt.wsConnected ? "✔" : "✖") : "—"}</td>
                    <td>{bot.discordBound ? "bound" : "—"}</td>
                    <td>
                      {rt?.bmServerId
                        ? `BM ${rt.bmServerId}${rt.bmBlocked ? ` (${rt.bmBlockKind || "blocked"})` : ""}`
                        : "—"}
                    </td>
                    <td>{rt ? rt.trackedCount : bot.trackedCount}</td>
                    <td>{bot.sharedWith}</td>
                    <td>
                      <button
                        disabled={busyBot === bot.id}
                        onClick={() => toggle(bot.id, bot.running ? "stop" : "start")}
                      >
                        {busyBot === bot.id ? "…" : bot.running ? "Stop" : "Start"}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* ---- Runtime + users ---- */}
      <div className="admin-tables admin-bottom">
        <div className="admin-panel">
          <h3>Runtime</h3>
          {!runtime ? (
            <p>node-bot runtime unreachable.</p>
          ) : (
            <div className="admin-chips">
              <span className="admin-chip">running bots: {runtime.bots.length}</span>
              <span className="admin-chip">
                discord: {runtime.discord.enabled ? (runtime.discord.ready ? "ready" : "connecting") : "disabled"}
              </span>
              <span className="admin-chip">FCM listeners: {runtime.fcmConnections}</span>
            </div>
          )}
        </div>
        <div className="admin-panel">
          <h3>Users</h3>
          {!overview ? (
            <p>—</p>
          ) : (
            <table className="bot-table admin-table">
              <thead>
                <tr><th>username</th><th>authorities</th></tr>
              </thead>
              <tbody>
                {overview.users.map((u) => (
                  <tr key={u.id}>
                    <td>{u.username}</td>
                    <td>{u.authorities.length ? u.authorities.join(", ") : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
};

export default Admin;
