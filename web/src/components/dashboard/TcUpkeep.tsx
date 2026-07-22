import React from "react";
import { DashboardTc } from "../../services/dashboardService";
import { fmtDuration, fmtQty } from "../../utils/mapMath";

// TC Upkeep panel: per TC a name + mono time-remaining, a 4px bar showing how
// FULL the cupboard is (occupied slots of 24), and the wood/stone/frags/HQM
// stock line.
//
// The bar used to scale the time left against a 48h window, which read as a
// fill gauge and lied twice over: a stuffed TC on a big base (23/24 slots, 8h
// of upkeep) drew a fifth full in amber — "nearly empty, act now" — when it was
// nearly full and there was nothing to add. Hours-left is a property of the
// base's burn rate, not of how full the box is, so the bar now shows the thing
// it looks like it shows and the hours stay a number.
//
// Amber only under 1h, matching RustPlusBot.UPKEEP_THRESHOLD_SECS. That
// threshold was 24h once and fired constantly, because a day of upkeep is the
// NORMAL state of a TC, not a warning.
const WARN_UNDER_MS = 3600 * 1000;

const MAT_LABEL: Record<string, string> = {
  wood: "wood",
  stone: "stone",
  frags: "frags",
  hqm: "HQM",
};

// What a decaying TC is out of. Rust stops protecting the moment a REQUIRED
// material runs out, so whatever still has stock isn't the blocker — it's one
// of the empties. Over-reports by design: a stone base needs no HQM, but its
// always-empty HQM reads the same as the stone that actually stopped it.
// (Same reasoning as upkeep.js emptyUpkeepMaterials, which words the bot's
// chat alert.)
const missingOf = (materials: DashboardTc["materials"]): string[] =>
  Object.entries(materials)
    .filter(([, qty]) => qty <= 0)
    .map(([name]) => MAT_LABEL[name] ?? name);

interface TcUpkeepProps {
  tcs: DashboardTc[] | null; // null = no device scan yet
  now: number;
}

const TcUpkeep: React.FC<TcUpkeepProps> = ({ tcs, now }) => {
  if (!tcs) return <p className="empty-note">waiting for the first device scan…</p>;
  if (tcs.length === 0) {
    return (
      <p className="empty-note">
        No TC monitor paired. Put a storage monitor on your Tool Cupboard, then{" "}
        <code>!add yourname</code>.
      </p>
    );
  }

  return (
    <div className="lv-tc-rows">
      {tcs.map((tc) => {
        const left = tc.expiresAt ? Math.max(0, tc.expiresAt - now) : 0;
        // Upkeep running out doesn't "expire" the building — it starts decaying,
        // which is what the bot says in chat too.
        const cls = left === 0 ? "decaying" : left < WARN_UNDER_MS ? "warn" : "ok";
        const pct = tc.slots
          ? Math.min(100, Math.round((tc.slots.used / tc.slots.capacity) * 100))
          : 0;
        const mats = Object.entries(tc.materials)
          .filter(([, qty]) => qty > 0)
          .map(([name, qty]) => `${MAT_LABEL[name] ?? name} ${fmtQty(qty)}`);
        const missing = left === 0 ? missingOf(tc.materials) : [];
        return (
          <div key={tc.id}>
            <div className="lv-tc-head">
              <span className="lv-tc-name">{tc.name}</span>
              <span className={`lv-tc-time ${cls}`}>
                {left === 0 ? "DECAYING" : fmtDuration(left)}
              </span>
            </div>
            {tc.slots && (
              <div
                className="lv-tc-bar"
                title={`${tc.slots.used} of ${tc.slots.capacity} resource slots hold upkeep material (the 5 tool slots don't count)`}
              >
                <div className="lv-tc-fill" style={{ width: `${pct}%` }} />
              </div>
            )}
            {(mats.length > 0 || tc.slots) && (
              <div className="lv-tc-res">
                {mats.map((m) => (
                  <span key={m}>{m}</span>
                ))}
                {tc.slots && (
                  <span className="lv-tc-slots">
                    {tc.slots.used}/{tc.slots.capacity} slots
                  </span>
                )}
              </div>
            )}
            {left === 0 && missing.length > 0 && (
              <div className="lv-tc-missing">
                {missing.length === 4 ? "TC is empty" : `out of ${missing.join(", ")}`}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};

export default TcUpkeep;
