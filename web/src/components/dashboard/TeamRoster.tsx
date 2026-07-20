import React from "react";
import { DashboardTeam } from "../../services/dashboardService";
import { fmtDuration } from "../../utils/mapMath";

// Teammate list for the live dashboard sidebar. All durations render against
// snapshot.now (server clock), not Date.now() — the 2s push cadence keeps them
// fresh enough.

interface TeamRosterProps {
  team: DashboardTeam | null;
  now: number;
}

const TeamRoster: React.FC<TeamRosterProps> = ({ team, now }) => {
  if (!team) return <p className="live-empty">waiting for the team poll…</p>;
  if (team.members.length === 0) return <p className="live-empty">The team is empty.</p>;

  // Online first, then alphabetical — stable while people idle.
  const members = [...team.members].sort((a, b) =>
    a.isOnline === b.isOnline ? a.name.localeCompare(b.name) : a.isOnline ? -1 : 1,
  );

  return (
    <ul className="live-roster">
      {members.map((m) => (
        <li key={m.steamId} className={`live-roster-row${m.isOnline ? "" : " offline"}`}>
          <span className={`live-dot ${m.isOnline ? "on" : "off"}`} />
          <span className="live-roster-name" title={m.steamId}>
            {m.name}
            {m.steamId === team.leaderSteamId ? " 👑" : ""}
          </span>
          <span className="live-roster-tags">
            {m.isOnline && !m.isAlive && (
              <span className="live-tag dead" title={m.deathTime ? `died ${fmtDuration(now - m.deathTime)} ago` : undefined}>
                dead{m.deathTime ? ` ${fmtDuration(now - m.deathTime)}` : ""}
              </span>
            )}
            {m.isAfk && m.lastMovedAt && (
              <span className="live-tag afk">AFK {fmtDuration(now - m.lastMovedAt)}</span>
            )}
          </span>
          <span className="live-roster-time">
            {m.isOnline
              ? m.onlineSince
                ? `on ${fmtDuration(now - m.onlineSince)}`
                : "online"
              : "offline"}
          </span>
        </li>
      ))}
    </ul>
  );
};

export default TeamRoster;
