import React, { useMemo } from "react";
import { CELL_SIZE, worldToImage } from "../../utils/mapMath";
import {
  isHiddenMonument,
  isUnderwaterLab,
  monumentName,
  UNDERWATER_LAB_NAME,
} from "../../utils/monumentNames";
import {
  HERO_GRID,
  HERO_GROUP,
  HERO_IMAGE_PX,
  HERO_META,
  HERO_ROCKS,
  HERO_TEAM,
} from "./heroSnapshot";

// The hero map: the live dashboard's map view, frozen.
//
// It draws the same layers in the same order (monuments under map features
// under teammates), through the same worldToImage geometry and the same .mm-*
// marker classes from App.css. The differences are deliberate and small:
//
//   * No pan, no zoom, no wheel handler. The hero is a picture, and a map that
//     ate the scroll wheel would trap anyone reading the page.
//   * Positions are percentages of the square scene instead of pixels inside a
//     transformed world, so the whole thing scales with the viewport.
//   * --zoom-scale is ~1 rather than the 0.5 the live map uses at fit zoom.
//     On the dashboard you zoom in to read a monument name; here there is no
//     zoom, so the names have to be legible as drawn.
//
// The shop and event layers came out on 2026-08-04 with the rest of the marker
// shelving; HERO_VENDYS / HERO_HELI / HERO_CARGO are still in heroSnapshot.ts.

const pct = (v: number, of: number) => `${(v / of) * 100}%`;

const HeroGrid: React.FC = () => {
  const { mapSize, oceanMargin, imageWidth, imageHeight } = HERO_META;
  const lines = useMemo(() => {
    const out: React.ReactNode[] = [];
    for (let k = 0; k * CELL_SIZE <= mapSize; k++) {
      const a = k * CELL_SIZE;
      out.push(
        <line key={`v${k}`} x1={a} y1={0} x2={a} y2={mapSize} />,
        <line key={`h${k}`} x1={0} y1={mapSize - a} x2={mapSize} y2={mapSize - a} />,
      );
    }
    return out;
  }, [mapSize]);

  return (
    <svg
      className="live-grid"
      style={{
        left: pct(oceanMargin, imageWidth),
        top: pct(oceanMargin, imageHeight),
        width: pct(imageWidth - 2 * oceanMargin, imageWidth),
        height: pct(imageHeight - 2 * oceanMargin, imageHeight),
      }}
      viewBox={`0 0 ${mapSize} ${mapSize}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <g className="live-grid-lines">{lines}</g>
    </svg>
  );
};

interface Marker {
  key: string;
  kind: string;
  x: number;
  y: number;
  label?: string;
  dead?: boolean;
}

const HeroMap: React.FC = () => {
  const markers = useMemo(() => {
    const place = (w: { x: number; y: number }) => {
      const { px, py } = worldToImage(w.x, w.y, HERO_META);
      return { x: px, y: py };
    };
    const out: Marker[] = [];

    // Monuments, lowest layer. Same filter and same naming the dashboard uses,
    // so a token this build doesn't know gets prettified instead of dropped.
    HERO_META.monuments
      .filter((m) => !isHiddenMonument(m.token))
      .forEach((m, i) => {
        const lab = isUnderwaterLab(m.token);
        out.push({
          key: `mon-${m.token}-${i}`,
          kind: lab ? "lab" : "monument",
          label: lab ? UNDERWATER_LAB_NAME : monumentName(m.token),
          ...place(m),
        });
      });

    // God rocks, above the monument names and below anything live. The live map
    // shortens these to the size alone (LARGE / MEDIUM / TINY) because the
    // toggle above it already says God rocks; the hero has no toggle, so the
    // name is written out in full.
    HERO_ROCKS.forEach((f, i) => {
      out.push({ key: `rock-${i}`, kind: "rock", label: f.label, ...place(f) });
    });

    // The shop stacks and the HELI / CARGO markers were drawn here until
    // 2026-08-04. This map is a promise about what the dashboard shows, and
    // Rust+ stopped sending vending and event markers, so the dashboard shows
    // none of them (MARKERS_SHELVED in ServerDashboard.tsx). The captured data
    // is still in heroSnapshot.ts, and the stacking maths is preserved below
    // the fold in git; put both back when the markers come back.

    out.push({
      key: "group",
      kind: "group",
      label: HERO_GRID.group,
      ...place(HERO_GROUP),
    });

    HERO_TEAM.forEach((m) =>
      out.push({
        key: `team-${m.name}`,
        kind: "teammate",
        label: m.name,
        dead: !m.alive,
        ...place(m),
      }),
    );

    return out;
  }, []);

  return (
    <div className="lp-map-scene">
      <img
        src="/hero-map.jpg"
        alt=""
        width={HERO_IMAGE_PX}
        height={HERO_IMAGE_PX}
        draggable={false}
      />
      <HeroGrid />
      {markers.map((m) => (
        <div
          key={m.key}
          className={`mm mm-${m.kind}${m.dead ? " dead" : ""}`}
          style={{ left: pct(m.x, HERO_META.imageWidth), top: pct(m.y, HERO_META.imageHeight) }}
        >
          {m.kind === "vendy-cluster" ? m.label : m.label && <span className="mm-label">{m.label}</span>}
        </div>
      ))}
    </div>
  );
};

export default HeroMap;
