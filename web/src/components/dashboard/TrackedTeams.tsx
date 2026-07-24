import React from "react";
import { DashboardGroup, DashboardTrackedPlayer } from "../../services/dashboardService";
import { fmtDuration } from "../../utils/mapMath";

// Tracked panel ("Top Row 3col" handoff): everything being tracked on this
// server — the map-placed groups AND the individually !track'd players —
// sharing one panel the way Smart Switches shares groups and devices.
//
// Group rows: grid tag, members as a running name list (online names bright,
// the rest dim), online/total count on the right. Player rows below: an
// online dot, the name, and online/"seen Xm ago" on the right.
//
// "seen 5m ago" only appears when the group/player is NOT online: with
// someone on, the status already says it, and the timestamp is noise. It's
// also omitted when we've never caught them online (lastSeen null —
// in-memory on the bot, so it starts empty after a restart and fills in
// from the polls).

interface TrackedTeamsProps {
  groups: DashboardGroup[];
  players: DashboardTrackedPlayer[];
  now: number;
  onSelect?: (name: string) => void;
}

const TrackedTeams: React.FC<TrackedTeamsProps> = ({ groups, players, now, onSelect }) => {
  if (groups.length === 0 && players.length === 0) {
    return (
      <p className="empty-note">
        Nobody tracked. Drop a team with <code>+ Group</code> on the map (or{" "}
        <code>!tgnew</code> in game), track players with <code>!track</code>.
      </p>
    );
  }

  return (
    <div className="lv-tt-rows">
      {groups.map((g) => {
        const online = g.members.filter((m) => m.online).length;
        const lastSeen = g.lastSeen ?? null;
        return (
          <div
            key={g.name}
            className={`lv-tt-row${onSelect ? " clickable" : ""}`}
            onClick={onSelect ? () => onSelect(g.name) : undefined}
          >
            <span className={`lv-tt-tag${online ? " on" : ""}`}>{g.name}</span>
            <div className="lv-tt-names">
              {g.members.length === 0 ? (
                <span className="lv-tt-empty">no members yet</span>
              ) : (
                g.members.map((m, i) => (
                  <span key={m.bmId} className={m.online ? "on" : undefined}>
                    {m.name}
                    {i < g.members.length - 1 ? ", " : ""}
                  </span>
                ))
              )}
            </div>
            <div className="lv-tt-right">
              <span className={`lv-tt-count${online ? " on" : ""}`}>
                {online}/{g.members.length}
              </span>
              {online === 0 && lastSeen !== null && (
                <span className="lv-tt-seen">seen {fmtDuration(now - lastSeen)} ago</span>
              )}
            </div>
          </div>
        );
      })}
      {players.length > 0 && (
        <div className="lv-tt-players">
          {players.map((p) => (
            <div key={p.bmId} className="lv-tt-player">
              <span className={`lv-tt-dot${p.online ? " on" : ""}`} />
              <span className={`lv-tt-pname${p.online ? " on" : ""}`}>
                {p.name}
                {p.trackedName && p.trackedName !== p.name ? ` (${p.trackedName})` : ""}
              </span>
              <span className={`lv-tt-pstatus${p.online ? " on" : ""}`}>
                {p.online
                  ? "online"
                  : p.lastSeen !== null
                    ? `seen ${fmtDuration(now - p.lastSeen)} ago`
                    : "offline"}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default TrackedTeams;
