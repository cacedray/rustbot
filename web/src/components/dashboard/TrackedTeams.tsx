import React, { useEffect, useState } from "react";
import { TOKEN } from "../../types";
import {
  DashboardGroup,
  DashboardTrackedPlayer,
  deleteGroup,
  untrackPlayer,
} from "../../services/dashboardService";
import { fmtDuration } from "../../utils/mapMath";
import ConfirmDialog from "../ConfirmDialog";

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
// Group member editing stays on the map (click the group's marker); the X on
// each card/row deletes the group / untracks the player, behind the app's own
// confirm dialog. Confirmed removals hide immediately (`removed`) and the set
// reconciles against the snapshot pushes, so a re-added name can't stay hidden.

interface TrackedTeamsProps {
  botId: string;
  token: TOKEN;
  groups: DashboardGroup[];
  players: DashboardTrackedPlayer[];
  now: number;
  // Viewer lacks input rights (role ACL) or the bot is unreachable — the
  // delete/untrack buttons disable rather than hide (read-only, not broken).
  disabled?: boolean;
}

type RemoveTarget = { kind: "group" | "player"; id: string; label: string };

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

const removedKey = (t: { kind: string; id: string }) =>
  t.kind === "group" ? `g:${t.id}` : `p:${t.id}`;

const TrackedTeams: React.FC<TrackedTeamsProps> = ({ botId, token, groups, players, now, disabled }) => {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [onlyOnline, setOnlyOnline] = useState(false);
  const [confirm, setConfirm] = useState<RemoveTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [removed, setRemoved] = useState<Set<string>>(new Set());

  // Drop optimistic hides once the snapshot no longer carries the entry —
  // otherwise re-tracking the same player later would render nothing.
  useEffect(() => {
    if (removed.size === 0) return;
    const live = new Set([
      ...groups.map((g) => `g:${g.name}`),
      ...players.map((p) => `p:${p.bmId}`),
    ]);
    const still = [...removed].filter((k) => live.has(k));
    if (still.length !== removed.size) setRemoved(new Set(still));
  }, [groups, players, removed]);

  const liveGroups = groups.filter((g) => !removed.has(`g:${g.name}`));
  const livePlayers = players.filter((p) => !removed.has(`p:${p.bmId}`));

  const doRemove = async () => {
    if (!confirm || busy) return;
    setBusy(true);
    const ok =
      confirm.kind === "group"
        ? await deleteGroup(botId, confirm.id, token)
        : await untrackPlayer(botId, confirm.id, token);
    setBusy(false);
    if (ok) {
      setRemoved((prev) => new Set(prev).add(removedKey(confirm)));
      setConfirm(null);
    }
    // Failure keeps the dialog open — the row visibly staying is the feedback.
  };

  const sortedGroups = [...liveGroups].sort(byName);
  const sortedPlayers = [...livePlayers].sort(byOnlineThenName);

  const totalPlayers = liveGroups.reduce((a, g) => a + g.members.length, 0) + livePlayers.length;
  const totalOnline =
    liveGroups.reduce((a, g) => a + g.members.filter((m) => m.online).length, 0) +
    livePlayers.filter((p) => p.online).length;

  const visiblePlayers = sortedPlayers.filter((p) => !onlyOnline || p.online);
  const playersOnline = livePlayers.filter((p) => p.online).length;

  return (
    <>
      <div className="panel-head lv-tt-head">
        <span className="panel-title">Tracked</span>
        <span className={`lv-tt-online${totalOnline ? " on" : ""}`}>{totalOnline} online</span>
        <span className="lv-tt-headmeta">
          · {liveGroups.length} {liveGroups.length === 1 ? "group" : "groups"} / {totalPlayers}{" "}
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

      {liveGroups.length === 0 && livePlayers.length === 0 ? (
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
                <div className="lv-tt-card-head">
                  <button
                    type="button"
                    className="lv-tt-card-toggle"
                    onClick={() => setExpanded((s) => ({ ...s, [g.name]: !s[g.name] }))}
                  >
                    <span className={`lv-tt-tag${online ? " on" : ""}`}>{g.name}</span>
                    <span className="lv-tt-spacer" />
                    <span className={`lv-tt-count${online ? " on" : ""}`}>
                      {online}/{g.members.length}
                    </span>
                    <span className="lv-tt-caret">{open ? "▾" : "▸"}</span>
                  </button>
                  <button
                    type="button"
                    className="lv-tt-x"
                    aria-label={`delete group ${g.name}`}
                    title="delete group"
                    disabled={disabled}
                    onClick={() => setConfirm({ kind: "group", id: g.name, label: g.name })}
                  >
                    ×
                  </button>
                </div>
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
                  {playersOnline}/{livePlayers.length} online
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
                    <button
                      type="button"
                      className="lv-tt-x"
                      aria-label={`stop tracking ${p.name}`}
                      title="stop tracking"
                      disabled={disabled}
                      onClick={() => setConfirm({ kind: "player", id: p.bmId, label: p.name })}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {confirm && (
        <ConfirmDialog
          title={confirm.kind === "group" ? "Delete this group?" : "Stop tracking this player?"}
          detail={confirm.label}
          confirmLabel={confirm.kind === "group" ? "Delete" : "Untrack"}
          busy={busy}
          onConfirm={doRemove}
          onCancel={() => setConfirm(null)}
        />
      )}
    </>
  );
};

export default TrackedTeams;
