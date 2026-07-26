import React from "react";
import { DashboardTeam, DashboardTeamMember } from "../../services/dashboardService";
import { fmtDuration, gridRef } from "../../utils/mapMath";

// Team panel per the design handoff: 2-col grid, rows of status dot (green
// alive / red dead / grey offline at half opacity) + name (+ small LEADER /
// AFK tags) + right-aligned mono grid position. No death timers in the row —
// the tooltip keeps the detail. Offline rows reuse the position slot for how
// long they've been gone ("2d5h ago"; "—" when the bot never saw them online
// — lastOnlineAt persists bot-side, so restarts don't blank it).

interface TeamRosterProps {
  team: DashboardTeam | null;
  mapSize: number | null;
  now: number;
}

const rowTitle = (m: DashboardTeamMember, now: number) => {
  const parts = [m.steamId];
  if (m.isOnline && m.onlineSince) parts.push(`online for ${fmtDuration(now - m.onlineSince)}`);
  if (m.isOnline && !m.isAlive && m.deathTime) parts.push(`dead for ${fmtDuration(now - m.deathTime)}`);
  if (!m.isOnline && m.lastOnlineAt) parts.push(`last online ${fmtDuration(now - m.lastOnlineAt)} ago`);
  return parts.join(" · ");
};

const TeamRoster: React.FC<TeamRosterProps> = ({ team, mapSize, now }) => {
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
            </span>
            <span className="lv-team-pos">{pos}</span>
          </div>
        );
      })}
    </div>
  );
};

export default TeamRoster;
