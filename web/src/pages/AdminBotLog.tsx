import { useEffect, useState } from "react";
import { Navigate, useNavigate, useParams } from "react-router-dom";
import AppHeader from "../components/AppHeader";
import { useAuth } from "../context/AuthContext";
import {
  AdminBot,
  ChatLogRow,
  TeamSnapshot,
  getAdminBotChat,
  getAdminBotTeam,
  getAdminOverview,
} from "../services/adminService";

// Per-bot chat transcript, one level below /admin. Opens with the newest page,
// stays live via a poll that merges by row id, and pages backwards through the
// retained month with "Load older" (the backend drops the previous month's rows
// on the 1st via a Mongo TTL index).
const POLL_MS = 5000;
// The roster is background info (the bot itself polls 1/s) — 30s is plenty.
const TEAM_POLL_MS = 30000;
const PAGE_SIZE = 200;

const fmtTime = (ts?: number | null) => (ts ? new Date(ts).toLocaleTimeString() : "—");

// Newest first; id (Mongo ObjectId) breaks same-millisecond ties.
const byNewest = (a: ChatLogRow, b: ChatLogRow) => {
  const diff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
  return diff !== 0 ? diff : b.id.localeCompare(a.id);
};

// Rows are immutable, so when a poll brings nothing new, hand back the SAME
// array — setState bails out and the table skips a pointless re-render. The
// sort only ever runs on actual merges.
const mergeRows = (current: ChatLogRow[], incoming: ChatLogRow[]) => {
  const known = new Set(current.map((r) => r.id));
  const fresh = incoming.filter((r) => !known.has(r.id));
  if (fresh.length === 0) return current;
  return [...current, ...fresh].sort(byNewest);
};

const AdminBotLog = () => {
  const { botId } = useParams<{ botId: string }>();
  const { token, isSystemAdmin } = useAuth();
  const navigate = useNavigate();
  const [bot, setBot] = useState<AdminBot | null | undefined>(undefined);
  const [team, setTeam] = useState<TeamSnapshot | null>(null);
  const [rows, setRows] = useState<ChatLogRow[] | null>(null);
  const [lastRefresh, setLastRefresh] = useState<number | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [historyExhausted, setHistoryExhausted] = useState(false);

  useEffect(() => {
    if (!botId) return;
    let live = true;

    // The bot's identity/state row — once, from the same overview the list
    // uses. A failed fetch keeps the loading state (undefined) instead of
    // claiming "unknown bot": null strictly means "overview loaded, id absent".
    getAdminOverview(token).then((o) => {
      if (live && o) setBot(o.bots.find((b) => b.id === botId) ?? null);
    });

    const poll = async () => {
      const page = await getAdminBotChat(botId, token, PAGE_SIZE);
      if (!live || !page) return;
      setRows((current) => mergeRows(current ?? [], page));
      setLastRefresh(Date.now());
    };
    poll();
    const timer = setInterval(poll, POLL_MS);

    const pollTeam = async () => {
      const t = await getAdminBotTeam(botId, token);
      if (live) setTeam(t);
    };
    pollTeam();
    const teamTimer = setInterval(pollTeam, TEAM_POLL_MS);

    return () => {
      live = false;
      clearInterval(timer);
      clearInterval(teamTimer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId]);

  if (!isSystemAdmin) return <Navigate to="/dashboard" replace />;
  if (!botId) return <Navigate to="/admin" replace />;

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

  return (
    <div className="content">
      <AppHeader
        badge="Admin"
        identName={
          bot === undefined ? "Bot" : bot === null ? "Unknown bot" : bot.name || "(unnamed)"
        }
        // Everything the old "Bot" card carried, folded into one mono line.
        identSub={
          bot
            ? `${bot.ip}:${bot.port} · owner ${bot.ownerName} · discord ${
                bot.discordBound ? "bound" : "not bound"
              }`
            : undefined
        }
        hideAdminLink
        status={
          bot && (
            <div className={`status-pill ${bot.running ? "ok" : "down"}`}>
              <span className="status-pill-dot" />
              {bot.running ? "RUNNING" : "STOPPED"}
            </div>
          )
        }
        actions={
          <>
            <span className="admin-refresh">
              {lastRefresh ? `updated ${fmtTime(lastRefresh)}` : "loading…"}
            </span>
            <button className="ghost-btn" onClick={() => navigate("/admin")}>
              Back to bot list
            </button>
          </>
        }
      />

      <main className="page-main wide">
        {bot === null && (
          <section className="panel">
            <div className="panel-head">
              <h2 className="panel-title">Bot</h2>
            </div>
            <p className="empty-note">
              No bot with this id in the system — it may have been deleted.
            </p>
          </section>
        )}
        <section className="panel admin-team">
          <div className="panel-head">
            <h2 className="panel-title">Team</h2>
            {team && (
              <span className="panel-meta">
                {team.members.filter((m) => m.isOnline).length}/{team.members.length} online
              </span>
            )}
          </div>
          {!team ? (
            <p className="empty-note">
              No team data — {bot && !bot.running
                ? "the bot isn't running."
                : "waiting for the bot's team poll."}
            </p>
          ) : team.members.length === 0 ? (
            <p className="empty-note">The team is empty.</p>
          ) : (
            <table className="data-table dense">
              <thead>
                <tr>
                  <th>player</th>
                  <th>status</th>
                  <th>life</th>
                </tr>
              </thead>
              <tbody>
                {team.members.map((m) => (
                  <tr key={m.steamId}>
                    <td title={m.steamId}>
                      {m.name}
                      {m.steamId === team.leaderSteamId ? " 👑" : ""}
                    </td>
                    <td>
                      <span className={`status-ind ${m.isOnline ? "on" : "off"}`}>
                        <span className="status-dot" />
                        {m.isOnline ? "online" : "offline"}
                      </span>
                    </td>
                    <td>{m.isAlive ? "alive" : "dead"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        <section className="panel">
          <div className="panel-head">
            <h2 className="panel-title">Chat log</h2>
            <span className="panel-meta">
              {rows ? `${rows.length} rows · this month` : "loading…"}
            </span>
          </div>
          {!rows ? (
            <p className="empty-note">loading transcript…</p>
          ) : rows.length === 0 ? (
            <p className="empty-note">
              Nothing logged yet. Rows appear as soon as the bot sees team chat
              {bot?.discordBound ? " or Discord messages" : ""} (logging started
              with this feature's deploy; retention is the current month).
            </p>
          ) : (
            <>
              <div className="admin-log-wrap">
                <table className="data-table dense">
                  <thead>
                    <tr>
                      <th className="admin-col-time">time</th>
                      <th>kind</th>
                      <th>sender</th>
                      <th>message</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.id}>
                        <td className="admin-col-time mono">
                          {new Date(r.createdAt).toLocaleString()}
                        </td>
                        <td>
                          <span className={`admin-kind admin-kind-${r.kind}`}>
                            {r.kind}
                          </span>
                        </td>
                        <td title={r.steamId ?? undefined}>{r.sender ?? "—"}</td>
                        <td className="admin-log-msg">{r.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {!historyExhausted && rows.length >= PAGE_SIZE && (
                <div className="admin-body">
                  <button
                    className="admin-btn admin-log-older"
                    disabled={loadingOlder}
                    onClick={loadOlder}
                  >
                    {loadingOlder ? "…" : "Load older"}
                  </button>
                </div>
              )}
            </>
          )}
        </section>

        <footer className="page-footer">
          <span>Rustbot · Rust+ bot hosting</span>
        </footer>
      </main>
    </div>
  );
};

export default AdminBotLog;
