import React from "react";
import { DashboardTc } from "../../services/dashboardService";
import { fmtDuration, fmtQty } from "../../utils/mapMath";

// TC Upkeep panel (design handoff): per TC a name + mono time-remaining
// (green >1d, amber <12h, red EXPIRED), a 4px progress bar, and the
// wood/stone/frags/HQM stock line. Bar scales against a 48h window.

const BAR_FULL_MS = 48 * 3600 * 1000;
const WARN_UNDER_MS = 12 * 3600 * 1000;

interface TcUpkeepProps {
  tcs: DashboardTc[] | null; // null = no device scan yet
  now: number;
}

const TcUpkeep: React.FC<TcUpkeepProps> = ({ tcs, now }) => {
  if (!tcs) return <p className="lv-empty">waiting for the first device scan…</p>;
  if (tcs.length === 0) {
    return (
      <p className="lv-empty">
        No TC monitor paired. Put a storage monitor on your Tool Cupboard, then{" "}
        <code>!add &lt;name&gt;</code>.
      </p>
    );
  }

  return (
    <div className="lv-tc-rows">
      {tcs.map((tc) => {
        const left = tc.expiresAt ? Math.max(0, tc.expiresAt - now) : 0;
        const cls = left === 0 ? "expired" : left < WARN_UNDER_MS ? "warn" : "ok";
        const pct = Math.min(100, Math.round((left / BAR_FULL_MS) * 100));
        const mats = Object.entries(tc.materials)
          .filter(([, qty]) => qty > 0)
          .map(([name, qty]) => `${name === "hqm" ? "HQM" : name} ${fmtQty(qty)}`);
        return (
          <div key={tc.id}>
            <div className="lv-tc-head">
              <span className="lv-tc-name">{tc.name}</span>
              <span className={`lv-tc-time ${cls}`}>
                {left === 0 ? "EXPIRED" : fmtDuration(left)}
              </span>
            </div>
            <div className="lv-tc-bar">
              <div
                className={`lv-tc-fill${cls === "ok" ? "" : " warn"}`}
                style={{ width: `${pct}%` }}
              />
            </div>
            {mats.length > 0 && (
              <div className="lv-tc-res">
                {mats.map((m) => (
                  <span key={m}>{m}</span>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};

export default TcUpkeep;
