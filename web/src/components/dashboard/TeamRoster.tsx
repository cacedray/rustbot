import React from "react";
import { DashboardTeam, DashboardTeamMember } from "../../services/dashboardService";
import { fmtDuration, gridRef } from "../../utils/mapMath";

// Teammate rail rows: dot + name + ONE right-aligned value, priority
// dead > AFK > grid position > offline (mockup row contract). The richer
// detail (online-for, steamId) lives in the row tooltip. Durations render
// against snapshot.now (server clock), refreshed by the 2s push cadence.

interface TeamRosterProps {
  team: DashboardTeam | null;
  mapSize: number | null;
  now: number;
}

const rowValue = (m: DashboardTeamMember, mapSize: number | null, now: number) => {
  if (!m.isOnline) return { text: "offline", cls: "" };
  if (!m.isAlive) {
    return { text: m.deathTime ? `dead ${fmtDuration(now - m.deathTime)}` : "dead", cls: "state-dead" };
  }
  if (m.isAfk && m.lastMovedAt) {
    return { text: `AFK ${fmtDuration(now - m.lastMovedAt)}`, cls: "state-afk" };
  }
  return { text: mapSize ? gridRef(m.x, m.y, mapSize) : "online", cls: "" };
};

const rowTitle = (m: DashboardTeamMember, now: number) => {
  const parts = [m.steamId];
  if (m.isOnline && m.onlineSince) parts.push(`online for ${fmtDuration(now - m.onlineSince)}`);
  return parts.join(" · ");
};

const TeamRoster: React.FC<TeamRosterProps> = ({ team, mapSize, now }) => {
  if (!team) return <p className="live-empty">waiting for the team poll…</p>;
  if (team.members.length === 0) return <p className="live-empty">The team is empty.</p>;

  // Online first, then alphabetical — stable while people idle.
  const members = [...team.members].sort((a, b) =>
    a.isOnline === b.isOnline ? a.name.localeCompare(b.name) : a.isOnline ? -1 : 1,
  );

  return (
    <ul className="live-rows">
      {members.map((m) => {
        const value = rowValue(m, mapSize, now);
        const dot = !m.isOnline ? "off" : m.isAlive ? "on" : "dead";
        return (
          <li key={m.steamId} className={`live-row${m.isOnline ? "" : " dim"}`} title={rowTitle(m, now)}>
            <span className={`live-dot ${dot}`} />
            <span className="grow">
              {m.name}
              {m.steamId === team.leaderSteamId ? " 👑" : ""}
            </span>
            <span className={`num ${value.cls}`}>{value.text}</span>
          </li>
        );
      })}
    </ul>
  );
};

export default TeamRoster;
