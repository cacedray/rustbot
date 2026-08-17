import React from "react";
import {
  DashboardAuth,
  DashboardTeam,
  DashboardTeamMember,
} from "../../services/dashboardService";
import { fmtDuration, gridRef } from "../../utils/mapMath";

// Team panel per the design handoff: 2-col grid, rows of status dot (green
// alive / red dead / grey offline at half opacity) + name (+ small LEADER /
// AFK tags) + right-aligned mono grid position. No death timers in the row —
// the tooltip keeps the detail. Offline rows reuse the position slot for how
// long they've been gone ("2d5h ago"; "—" when the bot never saw them online
// — lastOnlineAt persists bot-side, so restarts don't blank it).
//
// Roles (friends & roles): each row also carries the member's EFFECTIVE chat
// role, derived from the same auth state the in-game gate reads (snapshot
// .auth), so the chips always match what chat actually does. The owner can
// cycle a member's standing from the row; owners and officers can grant the
// per-wipe auth. Both controls are hover-revealed, same idiom as the bot
// table's settings gear.

interface TeamRosterProps {
  team: DashboardTeam | null;
  mapSize: number | null;
  now: number;
  auth?: DashboardAuth | null;
  /** Viewer owns this bot — may edit the standing list from a row. */
  isOwner?: boolean;
  /** Viewer is owner or officer — may grant/revoke wipe-auth. */
  canPower?: boolean;
  onSetStanding?: (steamId: string, standing: "trusted" | "officer" | null) => void;
  onWipeAuth?: (steamId: string, grant: boolean) => void;
}

type Role = "owner" | "officer" | "member" | "guest";

// Same ladder as the chat gate (node-bot rustplus/commandAuth.js): owner >
// officer > trusted member > wipe-auth member > bypass member > guest.
const roleOf = (
  steamId: string,
  auth: DashboardAuth,
): { role: Role; viaWipeAuth: boolean; viaBypass: boolean } => {
  if (steamId === auth.playerId || (auth.ownerSteamId && steamId === auth.ownerSteamId)) {
    return { role: "owner", viaWipeAuth: false, viaBypass: false };
  }
  if (auth.officerSteamIds.includes(steamId)) {
    return { role: "officer", viaWipeAuth: false, viaBypass: false };
  }
  if (auth.trustedSteamIds.includes(steamId)) {
    return { role: "member", viaWipeAuth: false, viaBypass: false };
  }
  if (auth.wipeAuthSteamIds.includes(steamId)) {
    return { role: "member", viaWipeAuth: true, viaBypass: false };
  }
  if (auth.authBypassed) return { role: "member", viaWipeAuth: false, viaBypass: true };
  return { role: "guest", viaWipeAuth: false, viaBypass: false };
};

const rowTitle = (m: DashboardTeamMember, now: number) => {
  const parts = [m.steamId];
  if (m.isOnline && m.onlineSince) parts.push(`online for ${fmtDuration(now - m.onlineSince)}`);
  if (m.isOnline && !m.isAlive && m.deathTime) parts.push(`dead for ${fmtDuration(now - m.deathTime)}`);
  if (!m.isOnline && m.lastOnlineAt) parts.push(`last online ${fmtDuration(now - m.lastOnlineAt)} ago`);
  return parts.join(" · ");
};

const TeamRoster: React.FC<TeamRosterProps> = ({
  team,
  mapSize,
  now,
  auth,
  isOwner,
  canPower,
  onSetStanding,
  onWipeAuth,
}) => {
  if (!team) return <p className="empty-note">waiting for the team poll…</p>;
  if (team.members.length === 0) return <p className="empty-note">The team is empty.</p>;

  // Online first, then alphabetical — stable while people idle.
  const members = [...team.members].sort((a, b) =>
    a.isOnline === b.isOnline ? a.name.localeCompare(b.name) : a.isOnline ? -1 : 1,
  );

  return (
    <div className="lv-team-grid">
      {members.map((m) => {
        const dot = !m.isOnline ? "off" : m.isAlive ? "ok" : "dead";
        const pos =
          m.isOnline && mapSize
            ? gridRef(m.x, m.y, mapSize)
            : !m.isOnline && m.lastOnlineAt
              ? `${fmtDuration(now - m.lastOnlineAt)} ago`
              : "—";
        const standing = auth ? roleOf(m.steamId, auth) : null;
        // The next stop on the owner's standing cycle: none -> trusted ->
        // officer -> none. The button says what CLICKING does, not the state.
        const cycle: { next: "trusted" | "officer" | null; label: string } | null =
          standing === null || standing.role === "owner"
            ? null
            : standing.role === "officer"
              ? { next: null, label: "revoke" }
              : standing.role === "member" && !standing.viaWipeAuth && !standing.viaBypass
                ? { next: "officer", label: "admin" }
                : { next: "trusted", label: "trust" };
        // Wipe-auth applies to people with no standing: guests, or the
        // wipe-authed themselves (to revoke).
        const wipeable =
          standing !== null &&
          (standing.viaWipeAuth || standing.role === "guest" || standing.viaBypass);
        return (
          <div
            key={m.steamId}
            className={`lv-team-row${m.isOnline ? "" : " offline"}`}
            title={rowTitle(m, now)}
          >
            <span className={`lv-dot ${dot}`} />
            <span className="lv-team-name">
              {m.name}
              {m.steamId === team.leaderSteamId && <span className="lv-tag leader"> LEADER</span>}
              {m.isAfk && <span className="lv-tag afk"> AFK</span>}
              {standing && standing.role !== "member" && (
                // "ADMIN" is the web's name for the officer tier (a per-owner
                // bot role, not the site authority); the wire keeps "officer".
                <span className={`lv-tag role-${standing.role}`}>
                  {" "}
                  {standing.role === "officer" ? "ADMIN" : standing.role.toUpperCase()}
                </span>
              )}
              {standing && standing.role === "member" && (
                <span className="lv-tag role-member">
                  {" "}
                  {standing.viaWipeAuth ? "WIPE" : standing.viaBypass ? "BYPASS" : "MEMBER"}
                </span>
              )}
            </span>
            {(isOwner || canPower) && standing && standing.role !== "owner" && (
              <span className="lv-role-acts">
                {isOwner && cycle && onSetStanding && (
                  <button
                    type="button"
                    className="lv-role-btn"
                    title={
                      cycle.next === "officer"
                        ? "Make admin (can !auth teammates and start/stop, on every server you run)"
                        : cycle.next === "trusted"
                          ? "Trust (bot commands on every server you run, survives wipes)"
                          : "Drop from your standing list"
                    }
                    onClick={() => onSetStanding(m.steamId, cycle.next)}
                  >
                    {cycle.label}
                  </button>
                )}
                {canPower && wipeable && onWipeAuth && (
                  <button
                    type="button"
                    className="lv-role-btn"
                    title={
                      standing.viaWipeAuth
                        ? "Revoke this wipe's auth"
                        : "Auth for this wipe only (cleared when the map wipes)"
                    }
                    onClick={() => onWipeAuth(m.steamId, !standing.viaWipeAuth)}
                  >
                    {standing.viaWipeAuth ? "unauth" : "auth"}
                  </button>
                )}
              </span>
            )}
            <span className="lv-team-pos">{pos}</span>
          </div>
        );
      })}
    </div>
  );
};

export default TeamRoster;
