import React, { useEffect, useState } from "react";
import { TOKEN } from "../../types";
import {
  DashboardDeviceGroup,
  DashboardSwitch,
  toggleDeviceGroup,
  toggleSwitch,
} from "../../services/dashboardService";

// Smart Switches panel (redesign handoff "Smart Switches Panel"): each group is
// a section — name, GROUP badge, one tick per member, "n/m on", and an ALL
// toggle — over a 2-up grid of member tiles. Everything left over lands under
// an UNGROUPED rule.
//
// The ALL toggle draws the GROUP's own stored state, not a tally of its
// members. That's the one deliberate departure from the handoff (which derived
// the track from allOn/partial): here a group is itself a switch, so flipping
// a member individually must NOT move it. The ticks and the count are what
// report where the members actually sit.
//
// Toggling stays optimistic: a click flips immediately and remembers the
// intent; the next snapshot push confirms and clears the override, and a failed
// POST reverts on the spot. Override keys are namespaced ("g:base" vs a raw
// entity id) so a group and a device that share a name can't collide.

interface SmartSwitchesProps {
  switches: DashboardSwitch[] | null; // null = no device scan yet
  groups: DashboardDeviceGroup[] | null;
  botId: string;
  token: TOKEN;
  disabled: boolean; // bot offline — no toggling into the void
}

const groupKey = (name: string) => `g:${name}`;

const SmartSwitches: React.FC<SmartSwitchesProps> = ({
  switches,
  groups,
  botId,
  token,
  disabled,
}) => {
  const [pending, setPending] = useState<Record<string, boolean>>({});

  // Drop an override once the snapshot agrees with it (ack arrived).
  useEffect(() => {
    if (!switches && !groups) return;
    setPending((p) => {
      const next = { ...p };
      let changed = false;
      for (const sw of switches ?? []) {
        if (sw.id in next && sw.value === next[sw.id]) {
          delete next[sw.id];
          changed = true;
        }
      }
      for (const g of groups ?? []) {
        const key = groupKey(g.name);
        if (key in next && g.on === next[key]) {
          delete next[key];
          changed = true;
        }
      }
      return changed ? next : p;
    });
  }, [switches, groups]);

  if (!switches) {
    return <p className="empty-note">waiting for the first device scan…</p>;
  }

  const byId = new Map<string, DashboardSwitch>(switches.map((sw) => [sw.id, sw]));
  // Members the scan didn't return (unpowered, destroyed, request dropped)
  // simply don't draw — the group keeps them, there's just no tile to show.
  // Counts and toggleability run on the STORED membership, not the resolved
  // tiles: a group whose members a scan missed is still a real group the bot
  // can SET (chat !t proves it), so it must not read as empty or lock its
  // ALL toggle.
  const sections = (groups ?? []).map((g) => ({
    group: g,
    members: g.members.map((id) => byId.get(id)).filter((sw): sw is DashboardSwitch => !!sw),
  }));
  const grouped = new Set(sections.flatMap((s) => s.members.map((m) => m.id)));
  const ungrouped = switches.filter((sw) => !grouped.has(sw.id));

  if (switches.length === 0 && sections.length === 0) {
    return (
      <p className="empty-note">
        No smart switches paired. Pair one in game, then <code>!add yourname</code>.
      </p>
    );
  }

  const flip = async (
    key: string,
    current: boolean | null,
    send: (target: boolean) => Promise<boolean>,
  ) => {
    const target = !(pending[key] ?? current);
    setPending((p) => ({ ...p, [key]: target }));
    const ok = await send(target);
    if (!ok) {
      setPending((p) => {
        const next = { ...p };
        delete next[key];
        return next;
      });
    }
  };

  const shownOf = (sw: DashboardSwitch) => pending[sw.id] ?? sw.value;
  const onCount = (list: DashboardSwitch[]) => list.filter((sw) => shownOf(sw)).length;

  const tile = (sw: DashboardSwitch) => {
    const shown = shownOf(sw);
    return (
      <button
        key={sw.id}
        type="button"
        className={`lv-sw-tile${shown ? " on" : ""}`}
        aria-label={`toggle ${sw.name}`}
        disabled={disabled || shown === null}
        onClick={() => flip(sw.id, shown, (t) => toggleSwitch(botId, sw.id, t, token))}
      >
        <span className="lv-sw-dot" />
        <span className="lv-sw-tname">{sw.name}</span>
        <span className="lv-sw-state">
          {shown === null ? "N/A" : shown ? "ON" : "OFF"}
        </span>
        <span className="lv-switch sm">
          <span className="knob" />
        </span>
      </button>
    );
  };

  return (
    <div className="lv-sw-rows">
      {sections.map(({ group, members }) => {
        const key = groupKey(group.name);
        const shown = pending[key] ?? group.on;
        return (
          <section className="lv-sw-group" key={group.name}>
            <header className="lv-sw-ghead">
              <span className="lv-sw-gname">{group.name}</span>
              <span className="lv-sw-badge">GROUP</span>
              <span className="lv-sw-ticks">
                {members.map((m) => (
                  <span key={m.id} className={`lv-sw-tick${shownOf(m) ? " on" : ""}`} />
                ))}
              </span>
              <span className={`lv-sw-count${onCount(members) ? " on" : ""}`}>
                {onCount(members)}/{group.members.length} on
              </span>
              <span className="lv-sw-gap" />
              <span className="lv-sw-all">ALL</span>
              <button
                type="button"
                className={`lv-switch${shown ? " on" : ""}`}
                aria-label={`toggle all in ${group.name}`}
                disabled={disabled || group.members.length === 0}
                onClick={() =>
                  flip(key, shown, (t) => toggleDeviceGroup(botId, group.name, t, token))
                }
              >
                <span className="knob" />
              </button>
            </header>
            {members.length > 0 && (
              <div className="lv-sw-tiles">{members.map(tile)}</div>
            )}
          </section>
        );
      })}
      {ungrouped.length > 0 && (
        <section className="lv-sw-group">
          <header className="lv-sw-ghead">
            <span className="lv-sw-ungrouped">UNGROUPED</span>
            <span className="lv-sw-rule" />
            <span className="lv-sw-count">
              {onCount(ungrouped)}/{ungrouped.length} on
            </span>
          </header>
          <div className="lv-sw-tiles">{ungrouped.map(tile)}</div>
        </section>
      )}
    </div>
  );
};

export default SmartSwitches;
