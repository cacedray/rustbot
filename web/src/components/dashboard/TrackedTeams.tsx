import React, { useState } from "react";
import { DashboardGroup, DashboardTrackedPlayer } from "../../services/dashboardService";
import { fmtDuration } from "../../utils/mapMath";

// Tracked panel, built to the TrackedPanel.jsx design handoff (2026-07-24):
// group CARDS + a two-column player grid in one module, with an ALL/ONLINE
// filter in the head. The component owns its whole panel (head included) so
// the filter lives where the handoff puts it; the page only provides the
// <section className="panel"> shell.
//
// Behavior from the handoff:
//  - Collapsed group cards list only ONLINE members, "+N" for the rest
//    (fully-offline collapsed cards preview the first 2). Clicking the card
//    head expands the full roster; fully-offline groups show "seen Xm ago".
//  - ONLINE trims everything to online members/players; cards stay visible
//    (their "+N" and last-seen still tell the story).
//  - Player rows: dot, name, and a last-seen duration only when offline.
// The body scrolls inside the panel's fixed space — scrollbar hidden
// (.lv-tt-rows), same invisible-scroll idiom as the switches panel.
// Group member editing stays on the map (click the group's marker).

interface TrackedTeamsProps {
  groups: DashboardGroup[];
  players: DashboardTrackedPlayer[];
  now: number;
}

// Alphabetical everywhere (user call): group cards, members inside a card,
// and the player grid. numeric:true keeps grid names sane (F5 before F12).
const byName = (a: { name: string }, b: { name: string }) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });

// The flat player grid puts ONLINE first, alphabetical within each half — under
// ALL the online ones would otherwise scatter through a long offline list, and
// they're the only rows that need reading at a glance. Group cards keep the
// plain alphabetical order: they already surface their online members.
const byOnlineThenName = (a: DashboardTrackedPlayer, b: DashboardTrackedPlayer) =>
  Number(b.online) - Number(a.online) || byName(a, b);

const TrackedTeams: React.FC<TrackedTeamsProps> = ({ groups, players, now }) => {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [onlyOnline, setOnlyOnline] = useState(false);

  const sortedGroups = [...groups].sort(byName);
  const sortedPlayers = [...players].sort(byOnlineThenName);

  const totalPlayers = groups.reduce((a, g) => a + g.members.length, 0) + players.length;
  const totalOnline =
    groups.reduce((a, g) => a + g.members.filter((m) => m.online).length, 0) +
    players.filter((p) => p.online).length;

  const visiblePlayers = sortedPlayers.filter((p) => !onlyOnline || p.online);
  const playersOnline = players.filter((p) => p.online).length;

  return (
    <>
      <div className="panel-head lv-tt-head">
        <span className="panel-title">Tracked</span>
        <span className={`lv-tt-online${totalOnline ? " on" : ""}`}>{totalOnline} online</span>
        <span className="lv-tt-headmeta">
          · {groups.length} {groups.length === 1 ? "group" : "groups"} / {totalPlayers}{" "}
          {totalPlayers === 1 ? "player" : "players"}
        </span>
        <div className="lv-tt-filter">
          <button
            type="button"
            className={onlyOnline ? undefined : "active"}
            onClick={() => setOnlyOnline(false)}
          >
            ALL
          </button>
          <button
            type="button"
            className={onlyOnline ? "active" : undefined}
            onClick={() => setOnlyOnline(true)}
          >
            ONLINE
          </button>
        </div>
      </div>

      {groups.length === 0 && players.length === 0 ? (
        <p className="empty-note">
          Nobody tracked. Drop a team with <code>+ Group</code> on the map (or{" "}
          <code>!tgnew</code> in game), track players with <code>!track</code>.
        </p>
      ) : (
        <div className="lv-tt-rows">
          {sortedGroups.map((g) => {
            const members = [...g.members].sort(byName);
            const online = members.filter((m) => m.online).length;
            const open = !!expanded[g.name];
            let list = members.filter((m) => (onlyOnline || !open ? m.online : true));
            if (!open && !onlyOnline && list.length === 0) list = members.slice(0, 2);
            const hidden = members.length - list.length;
            const seen =
              online === 0 && g.lastSeen !== null
                ? `seen ${fmtDuration(now - g.lastSeen)} ago`
                : null;

            return (
              <div key={g.name} className={`lv-tt-card${online ? " on" : ""}`}>
                <button
                  type="button"
                  className="lv-tt-card-head"
                  onClick={() => setExpanded((s) => ({ ...s, [g.name]: !s[g.name] }))}
                >
                  <span className={`lv-tt-tag${online ? " on" : ""}`}>{g.name}</span>
                  <span className="lv-tt-spacer" />
                  <span className={`lv-tt-count${online ? " on" : ""}`}>
                    {online}/{g.members.length}
                  </span>
                  <span className="lv-tt-caret">{open ? "▾" : "▸"}</span>
                </button>
                <div className="lv-tt-members">
                  {list.map((m) => (
                    <span key={m.bmId} className={`lv-tt-member${m.online ? " on" : ""}`}>
                      {m.name}
                    </span>
                  ))}
                  {hidden > 0 && <span className="lv-tt-hidden">+{hidden}</span>}
                  {seen && <span className="lv-tt-seen">{seen}</span>}
                </div>
              </div>
            );
          })}

          {visiblePlayers.length > 0 && (
            <div className="lv-tt-psec">
              <div className="lv-tt-phead">
                <span className="lv-tt-plabel">PLAYERS</span>
                <span className="lv-tt-pline" />
                <span className="lv-tt-pcount">
                  {playersOnline}/{players.length} online
                </span>
              </div>
              <div className="lv-tt-pgrid">
                {visiblePlayers.map((p) => (
                  <div key={p.bmId} className={`lv-tt-player${p.online ? " on" : ""}`}>
                    <span className={`lv-tt-dot${p.online ? " on" : ""}`} />
                    <span
                      className={`lv-tt-pname${p.online ? " on" : ""}`}
                      title={
                        p.trackedName && p.trackedName !== p.name
                          ? `tracked as ${p.trackedName}`
                          : undefined
                      }
                    >
                      {p.name}
                    </span>
                    {!p.online && p.lastSeen !== null && (
                      <span className="lv-tt-plast">{fmtDuration(now - p.lastSeen)}</span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
};

export default TrackedTeams;
