import React from "react";
import { DashboardGroup } from "../../services/dashboardService";
import { fmtDuration } from "../../utils/mapMath";

// Tracked Teams panel ("Top Row 3col" handoff): one row per map-placed group —
// its grid tag, the members as a running name list (online names bright, the
// rest dim), and an online/total count on the right.
//
// "seen 5m ago" only appears when NOBODY in the group is online: with someone
// on, the count already says where they are, and the timestamp is noise. It's
// also omitted when we've never caught anyone online (lastSeen null — in-memory
// on the bot, so it starts empty after a restart and fills in from the polls).
//
// The handoff also had a description under each tag ("main base"); groups carry
// no such field — the name IS the grid cell — so the tag stands alone.

interface TrackedTeamsProps {
  groups: DashboardGroup[];
  now: number;
  onSelect?: (name: string) => void;
}

const TrackedTeams: React.FC<TrackedTeamsProps> = ({ groups, now, onSelect }) => {
  if (groups.length === 0) {
    return (
      <p className="empty-note">
        No teams tracked. Drop one with <code>+ Group</code> on the map.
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
    </div>
  );
};

export default TrackedTeams;
