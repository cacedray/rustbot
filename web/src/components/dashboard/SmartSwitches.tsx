import React, { useEffect, useState } from "react";
import { TOKEN } from "../../types";
import {
  DashboardDeviceGroup,
  DashboardSwitch,
  toggleDeviceGroup,
  toggleSwitch,
} from "../../services/dashboardService";

// Smart Switches panel (design handoff): rows of name + sub + 34x18 toggle.
// Optimistic: a click flips the knob immediately and remembers the intent;
// the next snapshot push (node updates its cache on ack) confirms and clears
// the override. A failed POST reverts on the spot.
//
// Device groups (!newgroup/!gadd) share the row shape and sit on top: a group
// is a switch that happens to drive several devices, and flipping it also
// moves its members' rows below. Group state is the GROUP's own — members are
// set to it, never polled for it — so the two never disagree on screen.
// Optimistic keys are namespaced ("g:base" vs a raw entity id) so a group and
// a device that share a name can't collide.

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
    return <p className="lv-empty">waiting for the first device scan…</p>;
  }

  const hasGroups = (groups ?? []).length > 0;
  if (switches.length === 0 && !hasGroups) {
    return (
      <p className="lv-empty">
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

  const row = (
    key: string,
    name: string,
    sub: string,
    shown: boolean | null,
    canToggle: boolean,
    send: (target: boolean) => Promise<boolean>,
  ) => (
    <div key={key} className="lv-sw-row">
      <div className="lv-sw-body">
        <div className="lv-sw-name">{name}</div>
        <div className="lv-sw-sub">{sub}</div>
      </div>
      <button
        type="button"
        className={`lv-switch${shown ? " on" : ""}`}
        aria-label={`toggle ${name}`}
        disabled={disabled || !canToggle}
        onClick={() => flip(key, shown, send)}
      >
        <span className="knob" />
      </button>
    </div>
  );

  return (
    <div className="lv-sw-rows">
      {(groups ?? []).map((g) => {
        const key = groupKey(g.name);
        const shown = pending[key] ?? g.on;
        return row(
          key,
          g.name,
          `group · ${g.size} ${g.size === 1 ? "device" : "devices"}`,
          shown,
          g.size > 0, // an empty group has nothing to set
          (target) => toggleDeviceGroup(botId, g.name, target, token),
        );
      })}
      {switches.map((sw) => {
        const shown = pending[sw.id] ?? sw.value;
        return row(
          sw.id,
          sw.name,
          `smart switch${shown === null ? " · no answer" : ""}`,
          shown,
          shown !== null,
          (target) => toggleSwitch(botId, sw.id, target, token),
        );
      })}
    </div>
  );
};

export default SmartSwitches;
