import { Fragment, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import RateChip from "../../components/RateChip";
import { useAuth } from "../../context/AuthContext";
import { AdminBot, RuntimeBot, adminToggleBot } from "../../services/adminService";
import { useAdminData } from "./AdminData";
import { StateDot } from "./shared";

// The full bot fleet: searchable, filterable, with the per-type Rust+ API
// breakdown behind each rate chip and the admin Start/Stop kill switch.

type Filter = "all" | "running" | "stopped" | "issues";

// "Issues" = running with the websocket down, or ≥70% of the Rust+ ceiling.
const hasIssue = (bot: AdminBot, rt: RuntimeBot | undefined) => {
  if (!bot.running) return false;
  if (rt && !rt.wsConnected) return true;
  const api = rt?.rustplus;
  if (api && api.bucket.refillPerSec > 0) {
    return api.lastMinTokens / (api.bucket.refillPerSec * 60) >= 0.7;
  }
  return false;
};

const Bots = () => {
  const { token } = useAuth();
  const { overview, runtime, refresh } = useAdminData();
  const navigate = useNavigate();
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [busyBot, setBusyBot] = useState<string | null>(null);
  // Bot whose Rust+ API per-type breakdown row is expanded (rate chip click).
  const [apiBot, setApiBot] = useState<string | null>(null);

  const runtimeByBot = useMemo(() => {
    const map = new Map<string, RuntimeBot>();
    runtime?.bots.forEach((b) => map.set(b.botId, b));
    return map;
  }, [runtime]);

  const bots = overview?.bots ?? [];
  const issues = bots.filter((b) => hasIssue(b, runtimeByBot.get(b.id)));

  const filters: { key: Filter; label: string }[] = [
    { key: "all", label: `All ${bots.length}` },
    { key: "running", label: `Running ${bots.filter((b) => b.running).length}` },
    { key: "stopped", label: `Stopped ${bots.filter((b) => !b.running).length}` },
    { key: "issues", label: `Issues ${issues.length}` },
  ];

  const query = q.trim().toLowerCase();
  const shown = bots
    .filter((b) => {
      if (!query) return true;
      const rt = runtimeByBot.get(b.id);
      const hay = `${b.name ?? ""} ${b.ownerName} ${b.ip}:${b.port} ${rt?.serverName ?? ""}`;
      return hay.toLowerCase().includes(query);
    })
    .filter((b) =>
      filter === "all"
        ? true
        : filter === "running"
          ? b.running
          : filter === "stopped"
            ? !b.running
            : issues.includes(b),
    );

  const toggle = async (botId: string, action: "start" | "stop") => {
    setBusyBot(botId);
    await adminToggleBot(botId, action, token);
    await refresh();
    setBusyBot(null);
  };

  return (
    <>
      <div className="admin-toolbar">
        <input
          className="admin-search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="search bot, owner, server…"
        />
        {filters.map((f) => (
          <button
            key={f.key}
            className={`console-tab ${filter === f.key ? "active" : ""}`}
            onClick={() => setFilter(f.key)}
          >
            {f.label}
          </button>
        ))}
        <div className="admin-toolbar-fill" />
        <span className="panel-meta">
          {overview
            ? `${shown.length} shown · ${overview.runningCount} running / ${bots.length} total`
            : "loading…"}
        </span>
      </div>

      <section className="panel">
        {!overview ? (
          <p className="empty-note">Backend overview unavailable.</p>
        ) : (
          <table className="data-table dense">
            <thead>
              <tr>
                <th>bot</th>
                <th>owner</th>
                <th>address</th>
                <th>state</th>
                <th>ws</th>
                <th>discord</th>
                <th>BM listening</th>
                <th className="num">rust+ tok/min</th>
                <th className="num">tracked</th>
                <th className="num">shared</th>
                <th className="admin-col-action"></th>
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 && (
                <tr>
                  <td colSpan={11} className="admin-empty">
                    {bots.length === 0 ? "no bots in the system" : "nothing matches the filter"}
                  </td>
                </tr>
              )}
              {shown.map((bot) => {
                const rt = runtimeByBot.get(bot.id);
                const api = rt?.rustplus ?? null;
                return (
                  <Fragment key={bot.id}>
                    <tr>
                      <td>
                        <button
                          className="link-btn"
                          onClick={() => navigate(`/admin/bots/${bot.id}`)}
                        >
                          {bot.name || "(unnamed)"}
                        </button>
                      </td>
                      <td>{bot.ownerName}</td>
                      <td className="admin-path">
                        {bot.ip}:{bot.port}
                      </td>
                      <td>
                        <StateDot on={bot.running} labels={["running", "stopped"]} />
                      </td>
                      <td className={rt && bot.running && !rt.wsConnected ? "admin-ws-down" : ""}>
                        {rt
                          ? rt.wsConnected
                            ? rt.hibernating
                              ? "connected · hib"
                              : "connected"
                            : "down (reconnecting)"
                          : "—"}
                      </td>
                      <td>{bot.discordBound ? "bound" : "—"}</td>
                      <td>
                        {rt?.bmServerId
                          ? `BM ${rt.bmServerId}${rt.bmBlocked ? ` (${rt.bmBlockKind || "blocked"})` : ""}`
                          : "—"}
                      </td>
                      <td className="num">
                        {api ? (
                          <RateChip
                            s={api}
                            onClick={() => setApiBot(apiBot === bot.id ? null : bot.id)}
                          />
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="num">{rt ? rt.trackedCount : bot.trackedCount}</td>
                      <td className="num">{bot.sharedWith}</td>
                      <td className="admin-col-action">
                        <button
                          className={`admin-btn ${bot.running ? "danger" : ""}`}
                          disabled={busyBot === bot.id}
                          onClick={() => toggle(bot.id, bot.running ? "stop" : "start")}
                        >
                          {busyBot === bot.id ? "…" : bot.running ? "Stop" : "Start"}
                        </button>
                      </td>
                    </tr>
                    {api && apiBot === bot.id && (
                      <tr className="admin-api-row">
                        <td colSpan={11}>
                          <div className="chip-row">
                            <span className="chip">
                              server bucket ~{api.bucket.tokens}/{api.bucket.cap} tokens (+
                              {api.bucket.refillPerSec}/s)
                            </span>
                            <span className="chip">
                              last min {api.lastMinCalls} calls · {api.lastMinTokens} tokens
                            </span>
                            <span className="chip">
                              last hour {api.lastHourCalls} calls · {api.lastHourTokens} tokens
                            </span>
                            <span className="chip">
                              total {api.totalCalls} calls · {api.totalTokens} tokens
                            </span>
                          </div>
                          <table className="data-table dense">
                            <thead>
                              <tr>
                                <th>request</th>
                                <th className="num">calls</th>
                                <th className="num">tokens</th>
                              </tr>
                            </thead>
                            <tbody>
                              {Object.entries(api.byType)
                                .sort(([, a], [, b]) => b.tokens - a.tokens)
                                .map(([type, c]) => (
                                  <tr key={type}>
                                    <td>{type}</td>
                                    <td className="num">{c.calls}</td>
                                    <td className="num">{c.tokens}</td>
                                  </tr>
                                ))}
                            </tbody>
                          </table>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
};

export default Bots;
