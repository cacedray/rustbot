import { useEffect, useState } from "react";
import { Navigate, useNavigate, useParams } from "react-router-dom";
import { useAuth } from "../../context/AuthContext";
import {
  ChatLogRow,
  DevicesSnapshot,
  TeamSnapshot,
  adminToggleBot,
  getAdminBotChat,
  getAdminBotDevices,
  getAdminBotTeam,
} from "../../services/adminService";
import { fmtDuration, useAdminData } from "./AdminData";

// Everything about one bot on one screen: identity + controls, status chips,
// Rust+ API usage and paired devices on the left, live team and the chat
// transcript on the right. Replaces the old AdminBotLog page (same URL).

const CHAT_POLL_MS = 5000;
// Roster + devices are background info — the bot itself polls far faster.
const SIDE_POLL_MS = 15000;
const PAGE_SIZE = 200;

// Newest first; id (Mongo ObjectId) breaks same-millisecond ties.
const byNewest = (a: ChatLogRow, b: ChatLogRow) => {
  const diff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
  return diff !== 0 ? diff : b.id.localeCompare(a.id);
};

// Rows are immutable, so when a poll brings nothing new, hand back the SAME
// array — setState bails out and the list skips a pointless re-render.
const mergeRows = (current: ChatLogRow[], incoming: ChatLogRow[]) => {
  const known = new Set(current.map((r) => r.id));
  const fresh = incoming.filter((r) => !known.has(r.id));
  if (fresh.length === 0) return current;
  return [...current, ...fresh].sort(byNewest);
};

const deviceStateTone = (state: string) =>
  state === "on" || state === "armed" || state === "ok" ? "on" : "off";

const BotDetail = () => {
  const { botId } = useParams<{ botId: string }>();
  const { token } = useAuth();
  const { overview, runtime, refresh } = useAdminData();
  const navigate = useNavigate();
  const [team, setTeam] = useState<TeamSnapshot | null>(null);
  const [devices, setDevices] = useState<DevicesSnapshot | null>(null);
  const [rows, setRows] = useState<ChatLogRow[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [historyExhausted, setHistoryExhausted] = useState(false);

  useEffect(() => {
    if (!botId) return;
    let live = true;

    const pollChat = async () => {
      const page = await getAdminBotChat(botId, token, PAGE_SIZE);
      if (!live || !page) return;
      setRows((current) => mergeRows(current ?? [], page));
    };
    pollChat();
    const chatTimer = setInterval(pollChat, CHAT_POLL_MS);

    const pollSide = async () => {
      const [t, d] = await Promise.all([
        getAdminBotTeam(botId, token),
        getAdminBotDevices(botId, token),
      ]);
      if (!live) return;
      setTeam(t);
      setDevices(d);
    };
    pollSide();
    const sideTimer = setInterval(pollSide, SIDE_POLL_MS);

    return () => {
      live = false;
      clearInterval(chatTimer);
      clearInterval(sideTimer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId]);

  if (!botId) return <Navigate to="/admin/bots" replace />;

  const bot = overview?.bots.find((b) => b.id === botId) ?? null;
  const rt = runtime?.bots.find((b) => b.botId === botId) ?? null;
  const api = rt?.rustplus ?? null;

  const act = async (action: "start" | "stop" | "restart") => {
    setBusy(action);
    await adminToggleBot(botId, action, token);
    await refresh();
    setBusy(null);
  };

  const loadOlder = async () => {
    if (!rows || rows.length === 0) return;
    setLoadingOlder(true);
    const oldest = rows[rows.length - 1];
    const page = await getAdminBotChat(botId, token, PAGE_SIZE, Date.parse(oldest.createdAt));
    if (page) {
      if (page.length < PAGE_SIZE) setHistoryExhausted(true);
      setRows((current) => mergeRows(current ?? [], page));
    }
    setLoadingOlder(false);
  };

  const chips: string[] = bot
    ? [
        bot.running ? (rt ? (rt.wsConnected ? "ws connected" : "ws DOWN · reconnecting") : "ws —") : "ws —",
        bot.discordBound ? "discord bound" : "discord —",
        rt?.bmServerId
          ? `BM ${rt.bmServerId}${rt.bmBlocked ? ` · ${rt.bmBlockKind || "blocked"}` : " · listening"}`
          : "BM —",
        `hibernating: ${rt?.hibernating ? "yes" : "no"}`,
        `tracked players: ${rt ? rt.trackedCount : bot.trackedCount}`,
        `shared with ${bot.sharedWith} users`,
        api?.startedAt && bot.running ? `up ${fmtDuration(Date.now() - api.startedAt)}` : "not running",
      ]
    : [];

  return (
    <>
      <div>
        <button className="ghost-btn" onClick={() => navigate("/admin/bots")}>
          ← Bots
        </button>
      </div>

      {overview && !bot ? (
        <section className="panel">
          <p className="empty-note">No bot with this id in the system, it may have been deleted.</p>
        </section>
      ) : (
        <section className="panel admin-ident">
          <div className="admin-ident-main">
            <div className="admin-ident-name">{bot ? bot.name || "(unnamed)" : "…"}</div>
            <div className="admin-ident-sub">
              {bot
                ? `${rt?.serverName ? `${rt.serverName} · ` : ""}${bot.ip}:${bot.port} · owner ${bot.ownerName}`
                : "loading…"}
            </div>
          </div>
          <div className="admin-ident-fill" />
          {bot && (
            <span className={`status-ind ${bot.running ? "on" : "off"}`}>
              <span className="status-dot" />
              {bot.running ? "running" : "stopped"}
            </span>
          )}
          <button className="ghost-btn" disabled={busy !== null} onClick={() => act("restart")}>
            {busy === "restart" ? "…" : "Restart"}
          </button>
          {bot && (
            <button
              className={`admin-btn ${bot.running ? "danger" : ""}`}
              disabled={busy !== null}
              onClick={() => act(bot.running ? "stop" : "start")}
            >
              {busy === "start" || busy === "stop" ? "…" : bot.running ? "Stop" : "Start"}
            </button>
          )}
        </section>
      )}

      {bot && (
        <div className="chip-row">
          {chips.map((c, i) => (
            <span key={i} className="chip">
              {c}
            </span>
          ))}
        </div>
      )}

      <div className="admin-2col">
        <div className="admin-col">
          <section className="panel">
            <div className="panel-head">
              <h2 className="panel-title">Rust+ API usage</h2>
              <span className="panel-meta">
                {api ? `ceiling ≈${api.bucket.refillPerSec * 60} tokens/min per player` : "—"}
              </span>
            </div>
            {!api ? (
              <p className="empty-note">
                No API data, {bot && !bot.running ? "the bot isn't running." : "waiting for the node-bot runtime."}
              </p>
            ) : (
              <>
                <div className="admin-body">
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
              </>
            )}
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2 className="panel-title">Paired devices</h2>
              <span className="panel-meta">
                {devices?.devices
                  ? `${devices.devices.length} devices${devices.groupCount != null ? ` · ${devices.groupCount} groups` : ""}`
                  : "—"}
              </span>
            </div>
            {!devices ? (
              <p className="empty-note">
                No device data, {bot && !bot.running ? "the bot isn't running." : "waiting for the node-bot runtime."}
              </p>
            ) : !devices.devices ? (
              <p className="empty-note">
                No scan yet — the first device scan lands within a minute while this page is open.
              </p>
            ) : devices.devices.length === 0 ? (
              <p className="empty-note">No devices paired (or all were purged on wipe).</p>
            ) : (
              <table className="data-table dense">
                <thead>
                  <tr>
                    <th>device</th>
                    <th>kind</th>
                    <th>group</th>
                    <th>state</th>
                  </tr>
                </thead>
                <tbody>
                  {devices.devices.map((d) => (
                    <tr key={d.id}>
                      <td>{d.name}</td>
                      <td className="admin-path">{d.kind}</td>
                      <td className="admin-path">{d.group ?? "—"}</td>
                      <td>
                        <span className={`status-ind ${deviceStateTone(d.state)}`}>
                          <span className="status-dot" />
                          {d.state}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </div>

        <div className="admin-col">
          <section className="panel">
            <div className="panel-head">
              <h2 className="panel-title">Team</h2>
              <span className="panel-meta">
                {team ? `${team.members.filter((m) => m.isOnline).length} online / ${team.members.length}` : "—"}
              </span>
            </div>
            {!team ? (
              <p className="empty-note">
                No team data, {bot && !bot.running ? "the bot isn't running." : "waiting for the bot's team poll."}
              </p>
            ) : team.members.length === 0 ? (
              <p className="empty-note">The team is empty.</p>
            ) : (
              team.members.map((m) => (
                <div key={m.steamId} className="admin-team-row">
                  <span className="admin-team-who">
                    <span className={`admin-alert-dot ${m.isOnline ? "ok" : ""}`} />
                    <span className={`admin-team-name${m.isOnline ? "" : " off"}`} title={m.steamId}>
                      {m.name}
                    </span>
                    {m.steamId === team.leaderSteamId && (
                      <span className="admin-team-note">leader</span>
                    )}
                  </span>
                  <span
                    className={`admin-team-status ${
                      m.isOnline ? (m.isAlive ? "ok" : "warn") : ""
                    }`}
                  >
                    {m.isOnline ? `ONLINE · ${m.isAlive ? "ALIVE" : "DEAD"}` : "OFFLINE"}
                  </span>
                </div>
              ))
            )}
          </section>

          <section className="panel">
            <div className="panel-head">
              <h2 className="panel-title">Chat log</h2>
              <span className="panel-meta">previous month auto-drops (TTL)</span>
            </div>
            {!rows ? (
              <p className="empty-note">loading transcript…</p>
            ) : rows.length === 0 ? (
              <p className="empty-note">
                Nothing logged yet. Rows appear as soon as the bot sees team chat
                {bot?.discordBound ? " or Discord messages" : ""}; retention is the current month.
              </p>
            ) : (
              <>
                <div className="admin-chat">
                  {rows.map((r) => (
                    <div key={r.id} className="admin-chat-line">
                      <span className="admin-chat-ts">
                        {new Date(r.createdAt).toLocaleTimeString()}
                      </span>
                      <span className="admin-chat-kind">{r.kind}</span>
                      <span className={`admin-chat-sender ${r.kind}`} title={r.steamId ?? undefined}>
                        {r.sender ?? "system"}
                      </span>
                      <span className="admin-chat-msg">{r.message}</span>
                    </div>
                  ))}
                </div>
                <div className="admin-body">
                  <button
                    className="ghost-btn"
                    disabled={loadingOlder || historyExhausted}
                    onClick={loadOlder}
                  >
                    {loadingOlder
                      ? "…"
                      : historyExhausted
                        ? "no older messages this month"
                        : "Load older"}
                  </button>
                </div>
              </>
            )}
          </section>
        </div>
      </div>
    </>
  );
};

export default BotDetail;
