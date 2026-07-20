import React from "react";
import { DashboardEvents } from "../../services/dashboardService";
import { fmtDuration, positionLabel } from "../../utils/mapMath";

// Event rail rows, last-seen style — "Patrol Heli · on map in G12",
// "Cargo Ship · 2h ago", "not seen yet". Matches !heli/!cargo semantics:
// the clock restarts with the bot process / a wipe.

interface EventStatusProps {
  events: DashboardEvents | null;
  mapSize: number | null;
  now: number;
}

const EventStatus: React.FC<EventStatusProps> = ({ events, mapSize, now }) => {
  if (!events) return <p className="live-empty">waiting for the marker poll…</p>;

  const grid = (p: { x: number; y: number } | null) =>
    p && mapSize ? ` in ${positionLabel(p.x, p.y, mapSize)}` : "";

  const rows: { name: string; active: boolean; text: string }[] = [
    {
      name: "Patrol Heli",
      active: !!events.heli.active,
      text: events.heli.active
        ? `on map${grid(events.heli.active)}`
        : events.heli.lastSpawn
          ? `${fmtDuration(now - events.heli.lastSpawn)} ago`
          : "not seen yet",
    },
    {
      name: "Cargo Ship",
      active: !!events.cargo.active,
      text: events.cargo.active
        ? `on map${grid(events.cargo.active)}`
        : events.cargo.lastSpawn
          ? `${fmtDuration(now - events.cargo.lastSpawn)} ago`
          : "not seen yet",
    },
    {
      name: "Large Oil",
      active: false,
      text: events.largeOil.lastCalled
        ? `called ${fmtDuration(now - events.largeOil.lastCalled)} ago`
        : "not called yet",
    },
    {
      name: "Small Oil",
      active: false,
      text: events.smallOil.lastCalled
        ? `called ${fmtDuration(now - events.smallOil.lastCalled)} ago`
        : "not called yet",
    },
    {
      name: "Deepsea",
      active: events.deepsea.open,
      text: events.deepsea.open ? `open${grid(events.deepsea.marker)}` : "closed",
    },
  ];

  return (
    <ul className="live-rows">
      {rows.map((r) => (
        <li key={r.name} className={`live-row${r.active ? "" : " dim"}`}>
          {r.active && <span className="live-dot on pulse" />}
          <span className="grow">{r.name}</span>
          <span className={`num${r.active ? " state-active" : ""}`}>{r.text}</span>
        </li>
      ))}
    </ul>
  );
};

export default EventStatus;
