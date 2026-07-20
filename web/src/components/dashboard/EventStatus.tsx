import React from "react";
import { DashboardEvents } from "../../services/dashboardService";
import { fmtDuration, positionLabel } from "../../utils/mapMath";

// Events panel per the design handoff: 2-col grid of rows, each with a 3px
// severity bar + title + detail line + right-aligned mono time.
// States: active (red bar, "LIVE"), recent (amber, <30m), stale (grey),
// never/not-called (dark bar, "—", half opacity). Timestamps are last-seen
// style — the clock restarts with the bot process / a wipe.

const RECENT_MS = 30 * 60 * 1000;

interface EventStatusProps {
  events: DashboardEvents | null;
  mapSize: number | null;
  now: number;
}

interface EvRow {
  label: string;
  detail: string;
  state: "active" | "recent" | "stale" | "never";
  time: string;
}

const seenRow = (
  label: string,
  active: { x: number; y: number } | null,
  lastSeen: number | null,
  neverText: string,
  now: number,
  grid: (p: { x: number; y: number } | null) => string,
): EvRow => {
  if (active) return { label, detail: `on map${grid(active)}`, state: "active", time: "LIVE" };
  if (lastSeen) {
    const ago = now - lastSeen;
    return {
      label,
      detail: "last seen",
      state: ago < RECENT_MS ? "recent" : "stale",
      time: `${fmtDuration(ago)} ago`,
    };
  }
  return { label, detail: neverText, state: "never", time: "—" };
};

const calledRow = (label: string, lastCalled: number | null, now: number): EvRow => {
  if (!lastCalled) return { label, detail: "not called yet", state: "never", time: "—" };
  const ago = now - lastCalled;
  return {
    label,
    detail: "crate called",
    state: ago < RECENT_MS ? "recent" : "stale",
    time: `${fmtDuration(ago)} ago`,
  };
};

const EventStatus: React.FC<EventStatusProps> = ({ events, mapSize, now }) => {
  if (!events) return <p className="lv-empty">waiting for the marker poll…</p>;

  const grid = (p: { x: number; y: number } | null) =>
    p && mapSize ? ` · ${positionLabel(p.x, p.y, mapSize)}` : "";

  const rows: EvRow[] = [
    seenRow("Patrol Helicopter", events.heli.active, events.heli.lastSpawn, "not seen yet", now, grid),
    seenRow("Cargo Ship", events.cargo.active, events.cargo.lastSpawn, "not seen yet", now, grid),
    calledRow("Large Oil crate", events.largeOil.lastCalled, now),
    calledRow("Small Oil crate", events.smallOil.lastCalled, now),
    events.deepsea.open
      ? { label: "Deepsea labs", detail: `open${grid(events.deepsea.marker)}`, state: "active", time: "LIVE" }
      : { label: "Deepsea labs", detail: "closed", state: "never", time: "—" },
    // Airdrop detection isn't wired yet (crate markers unparsed) — honest "—".
    { label: "Airdrop", detail: "no data yet", state: "never", time: "—" },
  ];

  return (
    <div className="lv-ev-grid">
      {rows.map((r) => (
        <div key={r.label} className={`lv-ev-row ${r.state}`}>
          <span className="lv-ev-bar" />
          <div className="lv-ev-body">
            <div className="lv-ev-title">{r.label}</div>
            <div className="lv-ev-detail">{r.detail}</div>
          </div>
          <span className="lv-ev-time">{r.time}</span>
        </div>
      ))}
    </div>
  );
};

export default EventStatus;
