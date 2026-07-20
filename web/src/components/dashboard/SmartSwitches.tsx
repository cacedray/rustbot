import React, { useEffect, useState } from "react";
import { TOKEN } from "../../types";
import { DashboardSwitch, toggleSwitch } from "../../services/dashboardService";

// Smart Switches panel (design handoff): rows of name + sub + 34x18 toggle.
// Optimistic: a click flips the knob immediately and remembers the intent;
// the next snapshot push (node updates its cache on ack) confirms and clears
// the override. A failed POST reverts on the spot.

interface SmartSwitchesProps {
  switches: DashboardSwitch[] | null; // null = no device scan yet
  botId: string;
  token: TOKEN;
  disabled: boolean; // bot offline — no toggling into the void
}

const SmartSwitches: React.FC<SmartSwitchesProps> = ({ switches, botId, token, disabled }) => {
  const [pending, setPending] = useState<Record<string, boolean>>({});

  // Drop an override once the snapshot agrees with it (ack arrived).
  useEffect(() => {
    if (!switches) return;
    setPending((p) => {
      const next = { ...p };
      let changed = false;
      for (const sw of switches) {
        if (sw.id in next && sw.value === next[sw.id]) {
          delete next[sw.id];
          changed = true;
        }
      }
      return changed ? next : p;
    });
  }, [switches]);

  if (!switches) {
    return <p className="lv-empty">waiting for the first device scan…</p>;
  }
  if (switches.length === 0) {
    return (
      <p className="lv-empty">
        No smart switches paired. Pair one in game, then <code>!add &lt;name&gt;</code>.
      </p>
    );
  }

  const flip = async (sw: DashboardSwitch) => {
    const target = !(pending[sw.id] ?? sw.value);
    setPending((p) => ({ ...p, [sw.id]: target }));
    const ok = await toggleSwitch(botId, sw.id, target, token);
    if (!ok) {
      setPending((p) => {
        const next = { ...p };
        delete next[sw.id];
        return next;
      });
    }
  };

  return (
    <div className="lv-sw-rows">
      {switches.map((sw) => {
        const shown = pending[sw.id] ?? sw.value;
        return (
          <div key={sw.id} className="lv-sw-row">
            <div className="lv-sw-body">
              <div className="lv-sw-name">{sw.name}</div>
              <div className="lv-sw-sub">
                smart switch{shown === null ? " · no answer" : ""}
              </div>
            </div>
            <button
              type="button"
              className={`lv-switch${shown ? " on" : ""}`}
              aria-label={`toggle ${sw.name}`}
              disabled={disabled || shown === null}
              onClick={() => flip(sw)}
            >
              <span className="knob" />
            </button>
          </div>
        );
      })}
    </div>
  );
};

export default SmartSwitches;
