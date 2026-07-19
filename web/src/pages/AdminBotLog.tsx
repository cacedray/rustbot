import { useEffect, useState } from "react";
import { Navigate, useNavigate, useParams } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import {
  AdminBot,
  ChatLogRow,
  RuntimeBot,
  TeamSnapshot,
  getAdminBotChat,
  getAdminBotTeam,
  getAdminOverview,
  getAdminRuntime,
} from "../services/adminService";
import RateChip from "../components/RateChip";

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
  const { token, isSystemAdmin, user } = useAuth();
  const navigate = useNavigate();
  const [bot, setBot] = useState<AdminBot | null | undefined>(undefined);
  const [team, setTeam] = useState<TeamSnapshot | null>(null);
  // This bot's node-bot runtime row (ws state, hibernation, Rust+ API ledger).
  const [rt, setRt] = useState<RuntimeBot | null>(null);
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
      const [t, r] = await Promise.all([
        getAdminBotTeam(botId, token),
        getAdminRuntime(token),
      ]);
      if (!live) return;
      setTeam(t);
      setRt(r?.bots.find((b) => b.botId === botId) ?? null);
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
      <header className="topbar">
        <div className="topbar-left">
          <div className="logo-tile">R</div>
          <span className="wordmark">Rustbot</span>
          <span className="admin-badge">Admin</span>
        </div>
        <div className="user-controll">
          <span className="admin-refresh">
            {lastRefresh ? `updated ${fmtTime(lastRefresh)}` : "loading…"}
          </span>
          <span className="topbar-user">{user}</span>
          <button className="ghost-btn" onClick={() => navigate("/admin")}>
            Back to bot list
          </button>
        </div>
      </header>

      <main className="admin-page admin-page-wide">
        <section className="admin-panel">
          <h3>
            {bot === undefined
              ? "Bot"
              : bot === null
                ? "Unknown bot"
                : bot.name || "(unnamed)"}
          </h3>
          {bot === null && (
            <p className="admin-empty">
              No bot with this id in the system — it may have been deleted.
            </p>
          )}
          {/* 2×2 grid: chips row on top (bot info | API stats), tables below
              (Team | Rust+ API). Grid rows are what keep the two headings —
              and so the two table header rows — on one line, even when either
              chip row wraps. Stacks to one column under 1000px, where the
              natural order still reads: bot info, API stats, Team, Rust+ API. */}
          <div className="admin-grid">
            <div className="admin-chips">
              {bot && (
                <>
                  <span className="admin-chip">{bot.running ? "running" : "stopped"}</span>
                  {rt?.hibernating && (
                    <span className="admin-chip" title="24h without a teammate online — map/BM scans released, team poll 1/min until someone returns">
                      💤 hibernating
                    </span>
                  )}
                  <span className="admin-chip">{bot.ip}:{bot.port}</span>
                  <span className="admin-chip">owner {bot.ownerName}</span>
                  <span className="admin-chip">
                    discord {bot.discordBound ? "bound" : "not bound"}
                  </span>
                </>
              )}
            </div>
            <div className="admin-chips">
              {rt?.rustplus && (
                <>
                  <RateChip s={rt.rustplus} />
                  <span className="admin-chip">
                    server bucket ~{rt.rustplus.bucket.tokens}/{rt.rustplus.bucket.cap} tokens
                    (+{rt.rustplus.bucket.refillPerSec}/s)
                  </span>
                  <span className="admin-chip">
                    last min {rt.rustplus.lastMinCalls} calls · {rt.rustplus.lastMinTokens} tokens
                  </span>
                  <span className="admin-chip">
                    last hour {rt.rustplus.lastHourCalls} calls · {rt.rustplus.lastHourTokens} tokens
                  </span>
                  <span className="admin-chip">
                    total {rt.rustplus.totalCalls} calls · {rt.rustplus.totalTokens} tokens
                  </span>
                </>
              )}
            </div>
            <div>
              <h4>Team</h4>
              {!team ? (
                <p className="admin-empty">
                  No team data — {bot && !bot.running
                    ? "the bot isn't running."
                    : "waiting for the bot's team poll."}
                </p>
              ) : team.members.length === 0 ? (
                <p className="admin-empty">The team is empty.</p>
              ) : (
                <table className="admin-table">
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
                          <span className={`admin-state ${m.isOnline ? "on" : "off"}`}>
                            <span className="admin-state-dot" />
                            {m.isOnline ? "online" : "offline"}
                          </span>
                        </td>
                        <td>{m.isAlive ? "alive" : "dead"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <div>
              <h4>Rust+ API</h4>
              {!rt?.rustplus ? (
                <p className="admin-empty">
                  No API data — {bot && !bot.running
                    ? "the bot isn't running."
                    : "waiting for the node-bot runtime."}
                </p>
              ) : (
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>request</th>
                      <th className="num">calls</th>
                      <th className="num">tokens</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(rt.rustplus.byType)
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
              )}
            </div>
          </div>

          <h4>Chat log</h4>
          {!rows ? (
            <p className="admin-empty">loading transcript…</p>
          ) : rows.length === 0 ? (
            <p className="admin-empty">
              Nothing logged yet. Rows appear as soon as the bot sees team chat
              {bot?.discordBound ? " or Discord messages" : ""} (logging started
              with this feature's deploy; retention is the current month).
            </p>
          ) : (
            <>
              <div className="admin-log-wrap">
                <table className="admin-table">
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
                        <td className="admin-col-time">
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
                <button
                  className="admin-btn admin-log-older"
                  disabled={loadingOlder}
                  onClick={loadOlder}
                >
                  {loadingOlder ? "…" : "Load older"}
                </button>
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
