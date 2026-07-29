import { Fragment, useEffect, useMemo, useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import AppHeader from "../components/AppHeader";
import AppFooter from "../components/AppFooter";
import { useAuth } from "../context/AuthContext";
import {
  AdminOverview,
  BmStats,
  GrantableAuthority,
  RuntimeStats,
  adminToggleBot,
  getAdminBm,
  getAdminOverview,
  getAdminRuntime,
  setUserAuthority,
} from "../services/adminService";
import RateChip from "../components/RateChip";
import { generateRegistrationToken } from "../services/botservices";
import { inviteLink } from "../services/invite";
import { copyText } from "../utils/clipboard";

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
        BattleMetrics upstream healthy, {bm.upstreamLastMin}/{bm.config.maxRpm} req in the
        last minute, {bm.upstreamLastHour} in the last hour
      </div>
    );
  const label =
    b.kind === "ip-ban"
      ? `IP-BANNED by BattleMetrics until ${fmtUntil(b.until)}`
      : b.kind === "disabled"
        ? "Gateway disabled by config (BM_DISABLED), zero upstream calls"
        : b.kind === "no-token"
          ? "No BattleMetrics token configured, zero upstream calls"
          : `Blocked (${b.kind}) until ${fmtUntil(b.until)}`;
  const cls = b.kind === "ip-ban" ? "err" : "warn";
  return (
    <div className={`admin-banner ${cls}`}>
      {label}
      {b.detail ? `, ${b.detail}` : ""}
    </div>
  );
};

const StateDot = ({ on, labels }: { on: boolean; labels: [string, string] }) => (
  <span className={`status-ind ${on ? "on" : "off"}`}>
    <span className="status-dot" />
    {on ? labels[0] : labels[1]}
  </span>
);

// Authorities that exist but are never handed out from here. The backend refuses
// to grant or revoke either (Authorities.GRANTABLE), so they render as facts
// about an account rather than as controls — and they DO render, because a role
// list that quietly omits the most privileged entry is worse than no list.
type FixedRole = { label: string; title: string };

const FIXED_ROLES: Record<string, FixedRole> = {
  owner: {
    label: "Owner",
    title: "Can grant and revoke roles. Set by OWNER_USERS in the deployment, not from here.",
  },
  service: {
    label: "Service",
    title: "The bot service's own account. Not a person, and not editable.",
  },
};

// hasOwnProperty, not `in`: authority strings come out of the database, and `in`
// would report a hand-written one called "constructor" or "toString" as a known
// fixed role and lock the whole row.
const fixedRole = (name: string): FixedRole | null =>
  Object.prototype.hasOwnProperty.call(FIXED_ROLES, name) ? FIXED_ROLES[name] : null;

// Everything an account holds that is not one of the toggles: owner, service,
// and any legacy string predating the allowlist (the original `admin` account
// still carries "addAuthorities", from an endpoint that no longer exists). All
// of it is shown and none of it is editable — a row that silently drops what it
// doesn't recognise can hide the most privileged grant on the account, which is
// the one thing this table exists to make visible.
const otherRoles = (held: string[], grantable: GrantableAuthority[]): FixedRole[] =>
  held
    .filter((a) => !grantable.some((g) => g.name === a))
    .map(
      (a) =>
        fixedRole(a) ?? { label: a, title: `Legacy authority, not managed from this panel.` },
    );

const Admin = () => {
  const { token, isSystemAdmin, isOwner } = useAuth();
  const navigate = useNavigate();
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [runtime, setRuntime] = useState<RuntimeStats | null>(null);
  const [bm, setBm] = useState<BmStats | null>(null);
  const [lastRefresh, setLastRefresh] = useState<number | null>(null);
  const [busyBot, setBusyBot] = useState<string | null>(null);
  // Bot whose Rust+ API per-type breakdown row is expanded (rate chip click).
  const [apiBot, setApiBot] = useState<string | null>(null);
  // Registration ("auth") code for onboarding a new account.
  const [authCode, setAuthCode] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [minting, setMinting] = useState(false);
  const [codeCopied, setCodeCopied] = useState(false);
  // "<username>:<authority>" of the role toggle currently in flight.
  const [roleBusy, setRoleBusy] = useState<string | null>(null);
  const [roleError, setRoleError] = useState<string | null>(null);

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

  // Mint a one-time registration code. Each click is a NEW code — the old one
  // stays valid until it's used or expires, so handing out two is fine.
  const mintAuthCode = async () => {
    setMinting(true);
    setCodeError(null);
    setCodeCopied(false);
    const code = await generateRegistrationToken(token);
    if (code) setAuthCode(code);
    else setCodeError("could not mint a code, check the backend");
    setMinting(false);
  };

  // copyText handles the plain-http case (LAN test stack) where
  // navigator.clipboard doesn't exist — and the hint SAYS whether it worked.
  //
  // What lands on the clipboard is the LINK, not the bare code: it carries the
  // code through the Steam round trip, so the invited person never has to find
  // the right box to paste into. The chip still shows the code, because that is
  // the thing that identifies this invite in the audit log.
  const copyAuthCode = async () => {
    if (!authCode) return;
    setCodeCopied(await copyText(inviteLink(authCode)));
  };

  const codeCopyHint = "click to copy the invite LINK · one use, expires in 24h";

  // Grant or revoke a role, then re-read the overview so the row shows what the
  // server actually stored rather than what we optimistically assumed.
  const setRole = async (username: string, authority: string, value: boolean) => {
    const key = `${username}:${authority}`;
    setRoleBusy(key);
    setRoleError(null);
    const result = await setUserAuthority(username, authority, value, token);
    if (!result.ok) setRoleError(result.error);
    await refresh();
    setRoleBusy(null);
  };

  // Sent by the backend, so the buttons can never offer a role it would refuse.
  const roles = overview?.grantableAuthorities ?? [];

  const counters = bm ? Object.entries(bm.counters) : [];

  return (
    <div className="content">
      <AppHeader
        badge="Admin"
        identName="System admin"
        identSub={lastRefresh ? `updated ${fmtTime(lastRefresh)}` : "loading…"}
        actions={
          <button className="ghost-btn" onClick={() => navigate("/admin/console")}>
            Consoles
          </button>
        }
      />

      <main className="page-main wide">
      {/* ---- BattleMetrics gateway ---- */}
      <section className="panel">
        <div className="panel-head">
          <h2 className="panel-title">BattleMetrics gateway</h2>
          <span className="panel-meta">
            {bm ? `up ${Math.floor(bm.uptimeSec / 3600)}h ${Math.floor((bm.uptimeSec % 3600) / 60)}m` : "—"}
          </span>
        </div>
        <div className="admin-body">
        <BmBanner bm={bm} />
        {bm && (
          <>
            <div className="chip-row">
              <span className="chip">budget {bm.config.maxRpm}/min · burst {bm.config.burst}</span>
              <span className="chip">last min {bm.upstreamLastMin}</span>
              <span className="chip">last hour {bm.upstreamLastHour}</span>
              <span className="chip">
                cache {bm.cache.hits}/{bm.cache.hits + bm.cache.misses} hits · {bm.cache.size} entries
              </span>
              <span className="chip">
                queued {bm.limiter.queued.interactive + bm.limiter.queued.background}
              </span>
              <span className="chip">breaker trips {bm.breaker.trips}</span>
              <span className="chip">token {bm.config.hasToken ? "set" : "MISSING"}</span>
            </div>
            <div className="admin-grid">
              <div>
                <h4>Per endpoint</h4>
                <table className="data-table dense">
                  <thead>
                    <tr>
                      <th>endpoint</th>
                      <th className="num">1m</th>
                      <th className="num">1h</th>
                      <th className="num">total</th>
                      <th className="num">cache</th>
                      <th className="num">blocked</th>
                      <th className="num">errors</th>
                    </tr>
                  </thead>
                  <tbody>
                    {counters.length === 0 && (
                      <tr>
                        <td colSpan={7} className="admin-empty">no traffic yet</td>
                      </tr>
                    )}
                    {counters.map(([family, c]) => (
                      <tr key={family}>
                        <td>{family}</td>
                        <td className="num">{c.upstreamLastMin}</td>
                        <td className="num">{c.upstreamLastHour}</td>
                        <td className="num">{c.upstreamTotal}</td>
                        <td className="num">{c.cacheHits}</td>
                        <td className="num">{c.blocked}</td>
                        <td className="num">{c.errors}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div>
                <h4>Recent upstream calls</h4>
                <table className="data-table dense">
                  <thead>
                    <tr>
                      <th className="admin-col-time">time</th>
                      <th>path</th>
                      <th className="num">status</th>
                      <th className="num">ms</th>
                    </tr>
                  </thead>
                  <tbody>
                    {bm.recentCalls.length === 0 && (
                      <tr>
                        <td colSpan={4} className="admin-empty">
                          none, nothing has left for BattleMetrics
                        </td>
                      </tr>
                    )}
                    {bm.recentCalls.slice(0, 10).map((c, i) => (
                      <tr key={i}>
                        <td className="admin-col-time">{fmtTime(c.ts)}</td>
                        <td className="admin-path" title={c.path}>{c.path}</td>
                        <td className="num">{c.status}</td>
                        <td className="num">{c.ms}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {bm.recentErrors.length > 0 && (
                  <>
                    <h4>Recent errors</h4>
                    <table className="data-table dense">
                      <thead>
                        <tr>
                          <th className="admin-col-time">time</th>
                          <th>kind</th>
                          <th>detail</th>
                        </tr>
                      </thead>
                      <tbody>
                        {bm.recentErrors.slice(0, 5).map((e, i) => (
                          <tr key={i}>
                            <td className="admin-col-time">{fmtTime(e.ts)}</td>
                            <td>{e.kind ?? e.status ?? "?"}</td>
                            <td className="admin-path" title={e.detail ?? ""}>{e.detail}</td>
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
      </section>

      {/* ---- Bots ---- */}
      <section className="panel">
        <div className="panel-head">
          <h2 className="panel-title">Bots</h2>
          {overview && (
            <span className="panel-meta">
              {overview.runningCount} running / {overview.bots.length} total
            </span>
          )}
        </div>
        {!overview ? (
          <p className="empty-note">Backend overview unavailable.</p>
        ) : (
          <table className="data-table dense">
            <thead>
              <tr>
                <th>server</th>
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
              {overview.bots.length === 0 && (
                <tr>
                  <td colSpan={11} className="admin-empty">no bots in the system</td>
                </tr>
              )}
              {overview.bots.map((bot) => {
                const rt = runtimeByBot.get(bot.id);
                const api = rt?.rustplus ?? null;
                return (
                  <Fragment key={bot.id}>
                  <tr>
                    <td>
                      {/* Opens the bot's chat transcript (one level deeper). */}
                      <button
                        className="link-btn"
                        onClick={() => navigate(`/admin/bots/${bot.id}`)}
                      >
                        {bot.name || "(unnamed)"}
                      </button>
                    </td>
                    <td>{bot.ownerName}</td>
                    <td className="admin-path">{bot.ip}:{bot.port}</td>
                    <td>
                      <StateDot on={bot.running} labels={["running", "stopped"]} />
                    </td>
                    <td>{rt ? (rt.wsConnected ? "connected" : "down") : "—"}</td>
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
                            server bucket ~{api.bucket.tokens}/{api.bucket.cap} tokens
                            (+{api.bucket.refillPerSec}/s)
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

      {/* ---- Runtime + users ---- */}
      <div className="admin-grid">
        <section className="panel">
          <div className="panel-head">
            <h2 className="panel-title">Runtime</h2>
            <span className="panel-meta">node-bot</span>
          </div>
          {!runtime ? (
            <p className="empty-note">node-bot runtime unreachable.</p>
          ) : (
            <div className="admin-body">
              <div className="chip-row">
                <span className="chip">running bots {runtime.bots.length}</span>
                <span className="chip">
                  discord{" "}
                  {runtime.discord.enabled
                    ? runtime.discord.ready
                      ? "ready"
                      : "connecting"
                    : "disabled"}
                </span>
                <span className="chip">FCM listeners {runtime.fcmConnections}</span>
              </div>

              {/* The platform's hard ceiling, per game server. A server accepts
                  5 Rust+ sockets per source IP and refuses the 6th outright, and
                  every bot here egresses from one IP — so this is "how full is
                  this server for ALL users", not just for us. */}
              {runtime.servers && runtime.servers.length > 0 && (
                <>
                  <h4>Game servers · Rust+ connection slots</h4>
                  <table className="data-table dense">
                    <thead>
                      <tr>
                        <th>server</th>
                        <th>address</th>
                        <th className="num">slots used</th>
                        <th className="num">tok/min</th>
                      </tr>
                    </thead>
                    <tbody>
                      {runtime.servers.map((s) => (
                        <tr key={s.serverKey}>
                          <td>{s.serverName || "(unnamed)"}</td>
                          <td className="admin-path">{s.serverKey}</td>
                          <td className="num">
                            <span className={`role-chip${s.atCeiling ? "" : " on"} fixed`}>
                              {s.connections}/{s.maxConnectionsPerIp}
                              {s.atCeiling ? " FULL" : ""}
                            </span>
                          </td>
                          <td className="num">{s.tokensPerMin}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <span className="panel-meta">
                    5 sockets per source IP is the game server's own limit, shared with
                    every other user of that server. A full one refuses the next bot.
                  </span>
                </>
              )}
            </div>
          )}
        </section>
        <section className="panel">
          <div className="panel-head">
            <h2 className="panel-title">Users</h2>
            {overview && <span className="panel-meta">{overview.users.length} total</span>}
          </div>
          {/* Onboarding lives where the user list is: registration is closed,
              so a new account only exists if an admin hands over a code. */}
          <div className="admin-body">
            <div className="chip-row">
              <button className="ghost-btn" onClick={mintAuthCode} disabled={minting}>
                {minting ? "Minting…" : "New invite code"}
              </button>
              {authCode && (
                <button
                  className="chip code-chip"
                  title="Click to copy"
                  onClick={copyAuthCode}
                >
                  {authCode}
                </button>
              )}
              <span className="panel-meta">
                {authCode
                  ? codeCopied
                    ? "copied to clipboard ✓"
                    : codeCopyHint
                  : codeError || "mints a one-use sign-up link, invite only"}
              </span>
            </div>
          </div>
          {!overview ? (
            <p className="empty-note">—</p>
          ) : (
            <>
              <table className="data-table dense">
                <thead>
                  <tr>
                    <th>username</th>
                    <th>roles</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.users.map((u) => {
                    const others = otherRoles(u.authorities, roles);
                    // Owner and the service account are off-limits as targets —
                    // the backend refuses either, so offering the buttons would
                    // only produce a 403 to explain away. A legacy authority is
                    // NOT a lock: that account's real roles stay editable.
                    const locked = u.authorities.some((a) => fixedRole(a) !== null);
                    return (
                      <tr key={u.id}>
                        <td>
                          {u.username}
                          {!u.enabled && <span className="role-note">disabled</span>}
                        </td>
                        <td>
                          <div className="role-chips">
                            {others.map((r) => (
                              <span key={r.label} className="role-chip on fixed" title={r.title}>
                                {r.label}
                              </span>
                            ))}
                            {roles.map((role) => {
                              const held = u.authorities.includes(role.name);
                              // Admin carries every operator permission
                              // implicitly (backend AuthUtils.hasAuthOrAdmin), so
                              // rendering "Invites" as off next to an admin who
                              // can already mint codes would simply be wrong.
                              const implied =
                                !held &&
                                role.name !== "admin" &&
                                u.authorities.includes("admin");
                              const key = `${u.username}:${role.name}`;
                              const editable = isOwner && !locked && !implied;
                              return (
                                <button
                                  key={role.name}
                                  type="button"
                                  className={`role-chip${held || implied ? " on" : ""}${
                                    editable ? "" : " fixed"
                                  }`}
                                  disabled={!editable || roleBusy === key}
                                  title={
                                    implied
                                      ? `${role.description} (already covered by Admin)`
                                      : role.description
                                  }
                                  onClick={() => setRole(u.username, role.name, !held)}
                                >
                                  {roleBusy === key ? "…" : role.label}
                                </button>
                              );
                            })}
                            {/* Only when there is genuinely nothing to draw —
                                the off-state toggles already say "holds
                                neither", so a "no roles" label beside them
                                would contradict the row it sits in. */}
                            {!others.length && !roles.length && (
                              <span className="role-note">—</span>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <div className="admin-body">
                <span className={`panel-meta${roleError ? " err" : ""}`}>
                  {roleError ??
                    (isOwner
                      ? "click a role to grant or revoke it · takes effect on their next request"
                      : "roles are read-only here — only the owner account can change them")}
                </span>
              </div>
            </>
          )}
        </section>
      </div>

      </main>
      <AppFooter />
    </div>
  );
};

export default Admin;
