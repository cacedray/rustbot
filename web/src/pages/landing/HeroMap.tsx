import React, { useMemo } from "react";
import { CELL_SIZE, worldToImage } from "../../utils/mapMath";
import {
  isHiddenMonument,
  isUnderwaterLab,
  monumentName,
  UNDERWATER_LAB_NAME,
} from "../../utils/monumentNames";
import {
  HERO_CARGO,
  HERO_FEATURES,
  HERO_GRID,
  HERO_GROUP,
  HERO_HELI,
  HERO_IMAGE_PX,
  HERO_META,
  HERO_TEAM,
  HERO_VENDYS,
} from "./heroSnapshot";

// The hero map: the live dashboard's map view, frozen.
//
// It draws the same layers in the same order (monuments under map features
// under shops under events under teammates), through the same worldToImage
// geometry and the same .mm-* marker classes from App.css. The differences are
// deliberate and small:
//
//   * No pan, no zoom, no wheel handler. The hero is a picture, and a map that
//     ate the scroll wheel would trap anyone reading the page.
//   * Positions are percentages of the square scene instead of pixels inside a
//     transformed world, so the whole thing scales with the viewport.
//   * Shops stack by a fixed image-space radius rather than by live zoom.
//   * --zoom-scale is ~1 rather than the 0.5 the live map uses at fit zoom.
//     On the dashboard you zoom in to read a monument name; here there is no
//     zoom, so the names have to be legible as drawn.

const pct = (v: number, of: number) => `${(v / of) * 100}%`;

// The live map stacks shops within 22 screen px of each other. The hero renders
// the map render at roughly a fifth of its pixel size, so the same rule in
// image space is about 2% of the image width, which is what collapses a mall's
// machines into one counted dot. Written as a ratio, not a constant, because
// the map render's resolution is the server's and changes with the map size.
const CLUSTER_IMAGE_PX = HERO_META.imageWidth * 0.02;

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

    // Water wells and god rocks, above the monument names and below anything
    // live.
    //
    // The one place the hero departs from the live map: rocks draw unlabelled.
    // On the dashboard they carry their size (LARGE / MEDIUM / TINY) and sit
    // behind a toggle you turn on when you are hunting a build spot. Here they
    // are always on and there are thirty of them, so the sizes stopped reading
    // as information and started reading as words scattered over the render.
    // The mark still says "god rock"; the legend names it.
    HERO_FEATURES.forEach((f, i) => {
      const rock = f.kind === "godrock";
      out.push({
        key: `${f.kind}-${i}`,
        kind: rock ? "rock" : "well",
        label: rock ? undefined : f.label,
        ...place(f),
      });
    });

    // Shops, greedily stacked in image space the way the live map stacks them
    // in screen space.
    const pts = HERO_VENDYS.map((v) => ({ id: v.id, ...place(v) }));
    const stacks: { x: number; y: number; count: number; id: number }[] = [];
    for (const p of pts) {
      const near = stacks.find((s) => Math.hypot(s.x - p.x, s.y - p.y) < CLUSTER_IMAGE_PX);
      if (near) near.count += 1;
      else stacks.push({ ...p, count: 1 });
    }
    stacks.forEach((s) =>
      out.push({
        key: `shop-${s.id}`,
        kind: s.count > 1 ? "vendy-cluster" : "vendy",
        label: s.count > 1 ? String(s.count) : undefined,
        x: s.x,
        y: s.y,
      }),
    );

    out.push({
      key: "group",
      kind: "group",
      label: HERO_GRID.group,
      ...place(HERO_GROUP),
    });
    out.push({ key: "heli", kind: "event-heli", label: "HELI", ...place(HERO_HELI) });
    out.push({ key: "cargo", kind: "event-cargo", label: "CARGO", ...place(HERO_CARGO) });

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
