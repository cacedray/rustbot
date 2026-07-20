import React from "react";
import { DashboardEvents } from "../../services/dashboardService";
import { fmtDuration, positionLabel } from "../../utils/mapMath";

// "Heli: 2h ago · Cargo: not seen yet · Large: called 13m ago" — last-seen
// status per event type, not a history (matches !heli/!cargo semantics: the
// clock restarts with the bot process / a wipe).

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
      text: events.deepsea.open
        ? `open${grid(events.deepsea.marker)}`
        : "closed",
    },
  ];

  return (
    <table className="live-events">
      <tbody>
        {rows.map((r) => (
          <tr key={r.name}>
            <td className="live-events-name">{r.name}</td>
            <td className={`live-events-state${r.active ? " active" : ""}`}>
              {r.active && <span className="live-dot on pulse" />}
              {r.text}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
};

export default EventStatus;
