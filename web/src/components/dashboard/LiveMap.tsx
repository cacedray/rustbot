import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MapMeta } from "../../services/dashboardService";
import {
  CELL_SIZE,
  gridColumnLetter,
  imageToWorld,
  worldToImage,
  WorldPoint,
} from "../../utils/mapMath";

// The interactive server map: pan/zoom container (CSS transform, no lib) with
// the map JPEG as base layer and absolutely-positioned DOM markers on top.
// Marker counts are tiny (~10 team + events + monuments), so DOM beats canvas
// here — hover/click come free (vendy/group markers use onClick, group
// placement uses onMapClick → imageToWorld).

export type MarkerKind =
  | "teammate"
  | "event-heli"
  | "event-cargo"
  | "event-crash"
  | "monument"
  | "vendy"
  | "lab"
  // RustMaps-only map features: neither is in Rust+'s monument list, so they
  // arrive from a separate fetch and get their own kinds and toggles.
  | "well"
  | "rock"
  | "group";

export interface MapMarkerItem {
  id: string;
  world: WorldPoint;
  kind: MarkerKind;
  label?: string;
  title?: string; // hover tooltip
  dead?: boolean; // teammate skull styling
  // Suppresses the position tween for THIS update: the marker didn't travel
  // there (respawn/teleport), so animating it would draw a path that never
  // happened. Class and coordinates land in the same style recalc, so the
  // browser applies the move with transitions off and the next push animates
  // again.
  jump?: boolean;
  onClick?: () => void; // clickable markers (vendys, groups) open a map panel
}

export interface MarkerLayerSpec {
  id: string;
  visible: boolean;
  items: MapMarkerItem[];
  // Stack items that sit within a screen-space radius of each other into one
  // numbered marker (shops); clusters split apart as the user zooms in.
  cluster?: boolean;
}

interface LiveMapProps {
  imageUrl: string | null;
  meta: MapMeta | null;
  layers: MarkerLayerSpec[];
  showGrid?: boolean;
  // A RustMaps heatmap overlay (transparent PNG) drawn between the base map and
  // the markers. null when off / not yet fetched.
  overlayUrl?: string | null;
  dimmed?: boolean; // bot offline — keep the last picture but mute it
  placing?: boolean; // group placement mode: crosshair, markers click-through
  onMapClick?: (world: WorldPoint) => void;
  // A clicked marker stack hands its members up (the page opens the
  // multi-shop panel).
  onClusterClick?: (items: MapMarkerItem[]) => void;
}

const MAX_ZOOM_OVER_FIT = 8;
const CLICK_SLOP_PX = 4;
// Screen distance under which clustered-layer markers stack into one count dot.
const CLUSTER_SCREEN_PX = 22;

// The in-game grid, drawn once per map as a single SVG over the playable
// square. viewBox is in WORLD units (y flipped when emitting coords), so
// lines/labels are laid out with the same numbers gridRef uses — the "G12" in
// a cell corner is exactly what the bot announces for that cell. Labels scale
// WITH the map: near-invisible at full view, readable once zoomed — no
// per-frame work.
const GridOverlay: React.FC<{ meta: MapMeta }> = ({ meta }) => {
  const { mapSize, oceanMargin, imageWidth, imageHeight } = meta;
  const content = useMemo(() => {
    const grids = Math.floor(mapSize / CELL_SIZE);
    const lines: React.ReactNode[] = [];
    const labels: React.ReactNode[] = [];
    for (let k = 0; k * CELL_SIZE <= mapSize; k++) {
      const at = k * CELL_SIZE;
      lines.push(
        <line key={`v${k}`} x1={at} y1={0} x2={at} y2={mapSize} />,
        <line key={`h${k}`} x1={0} y1={mapSize - at} x2={mapSize} y2={mapSize - at} />,
      );
    }
    for (let col = 0; col < grids; col++) {
      const letter = gridColumnLetter(col);
      for (let n = 0; n < grids; n++) {
        // Cell number n (0 at the TOP) spans world y [(grids-1-n)*150, (grids-n)*150].
        // Label tucked into the cell's top-left corner (handoff spec).
        const topWorldY = (grids - n) * CELL_SIZE;
        labels.push(
          <text key={`${col}:${n}`} x={col * CELL_SIZE + 8} y={mapSize - topWorldY + 26}>
            {letter}
            {n}
          </text>,
        );
      }
    }
    return { lines, labels };
  }, [mapSize]);

  return (
    <svg
      className="live-grid"
      style={{ left: oceanMargin, top: oceanMargin }}
      width={imageWidth - 2 * oceanMargin}
      height={imageHeight - 2 * oceanMargin}
      viewBox={`0 0 ${mapSize} ${mapSize}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <g className="live-grid-lines">{content.lines}</g>
      <g className="live-grid-labels">{content.labels}</g>
    </svg>
  );
};

// A RustMaps CDN heatmap laid over the playable square. RustMaps renders at
// 1px/world with a fixed 500-world ocean border each side (verified 2026-07-30:
// image px = worldSize + 1000), so the world square [0,size] is the middle
// `size` px of a `size+1000` px image. We scale that image to our own px-per-
// world (playablePx / mapSize) and clip to the playable square — the 500-world
// border falls outside the clip. The PNGs are transparent (alpha dots), so the
// base map shows through.
const RUSTMAPS_BORDER = 500;
const RustmapsOverlay: React.FC<{ meta: MapMeta; url: string }> = ({ meta, url }) => {
  const { mapSize, oceanMargin, imageWidth, imageHeight } = meta;
  const playablePx = imageWidth - 2 * oceanMargin;
  const k = playablePx / mapSize; // our image-px per world unit
  const imgSize = (mapSize + 2 * RUSTMAPS_BORDER) * k;
  const off = RUSTMAPS_BORDER * k;
  return (
    <div
      className="live-overlay-clip"
      style={{
        left: oceanMargin,
        top: oceanMargin,
        width: playablePx,
        height: imageHeight - 2 * oceanMargin,
      }}
      aria-hidden="true"
    >
      <img
        className="live-overlay-img"
        src={url}
        style={{ left: -off, top: -off, width: imgSize, height: imgSize }}
        draggable={false}
        alt=""
      />
    </div>
  );
};

const LiveMap: React.FC<LiveMapProps> = ({ imageUrl, meta, layers, showGrid, overlayUrl, dimmed, placing, onMapClick, onClusterClick }) => {
  const viewportRef = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);
  // Pan/zoom lives OUTSIDE React state: mousemove/wheel write the transform
  // (and the inverse marker scale, a CSS var) straight to the style — markers
  // only re-render when the 2s snapshot swaps the layers prop.
  const view = useRef({ tx: 0, ty: 0, s: 1, fit: 1 });
  const drag = useRef<{ x: number; y: number; tx: number; ty: number; moved: boolean } | null>(null);
  const metaRef = useRef<MapMeta | null>(null);
  metaRef.current = meta;
  const clickRef = useRef(onMapClick);
  clickRef.current = onMapClick;
  // Zoom mirrored into React ONLY so clustered layers re-group on zoom steps
  // (same-value sets are free; pan never touches it).
  const [scale, setScale] = useState(1);

  // Keep the map covering the viewport: on axes where the scaled image is
  // larger, no edge may move inside; on axes where it's smaller (letterbox at
  // fit zoom), stay centered.
  const clampView = useCallback(() => {
    const viewport = viewportRef.current;
    const m = metaRef.current;
    if (!viewport || !m) return;
    const v = view.current;
    const axis = (t: number, img: number, vp: number) => {
      const scaled = img * v.s;
      return scaled >= vp ? Math.min(0, Math.max(vp - scaled, t)) : (vp - scaled) / 2;
    };
    v.tx = axis(v.tx, m.imageWidth, viewport.clientWidth);
    v.ty = axis(v.ty, m.imageHeight, viewport.clientHeight);
  }, []);

  const applyView = useCallback(() => {
    const world = worldRef.current;
    if (!world) return;
    const { tx, ty, s, fit } = view.current;
    world.style.transform = `translate(${tx}px, ${ty}px) scale(${s})`;
    world.style.setProperty("--marker-scale", String(1 / s));
    // Zoom-following size for monument/vendy/lab/group markers: full size at
    // half zoom, shrinking toward fit (sqrt damps the swing so max zoom
    // doesn't balloon the labels). Screen scale ends up at sqrt(s/mid).
    const mid = fit * (MAX_ZOOM_OVER_FIT / 2);
    const factor = Math.min(1.5, Math.max(0.45, Math.sqrt(s / mid)));
    world.style.setProperty("--zoom-scale", String(factor / s));
    // Cluster dots hold a readability floor — a "3" must stay legible at the
    // far zoom-out where regular markers have shrunk.
    world.style.setProperty("--cluster-scale", String(Math.max(factor, 0.8) / s));
    setScale(s);
  }, []);

  // COVER-fit, not contain: the square map fills the 16:9 canvas edge to edge
  // (no ocean-blue letterbox columns) and this is also the zoom-out floor.
  const fitToViewport = useCallback(() => {
    const viewport = viewportRef.current;
    const m = metaRef.current;
    if (!viewport || !m) return;
    const fit = Math.max(
      viewport.clientWidth / m.imageWidth,
      viewport.clientHeight / m.imageHeight,
    );
    view.current.fit = fit;
    view.current.s = fit;
    view.current.tx = (viewport.clientWidth - m.imageWidth * fit) / 2;
    view.current.ty = (viewport.clientHeight - m.imageHeight * fit) / 2;
    applyView();
  }, [applyView]);

  // Refit when the map (re)arrives — a wipe swaps meta+image underneath us.
  useEffect(() => {
    fitToViewport();
  }, [fitToViewport, meta, imageUrl]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;

    const observer = new ResizeObserver(() => {
      // Keep the whole map in view on layout changes; user zoom re-fits too,
      // which is fine — resizes are rare on an all-day tab.
      fitToViewport();
    });
    observer.observe(viewport);

    // Native listener: React's onWheel can't preventDefault (passive), and the
    // page must not scroll while zooming the map.
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const { tx, ty, s, fit } = view.current;
      const factor = e.deltaY < 0 ? 1.2 : 1 / 1.2;
      const next = Math.min(fit * MAX_ZOOM_OVER_FIT, Math.max(fit, s * factor));
      if (next === s) return;
      const rect = viewport.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      // Zoom about the cursor: the map point under it stays put.
      view.current.tx = cx - ((cx - tx) * next) / s;
      view.current.ty = cy - ((cy - ty) * next) / s;
      view.current.s = next;
      clampView();
      applyView();
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      observer.disconnect();
      viewport.removeEventListener("wheel", onWheel);
    };
  }, [applyView, clampView, fitToViewport]);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, tx: view.current.tx, ty: view.current.ty, moved: false };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (Math.hypot(dx, dy) > CLICK_SLOP_PX) d.moved = true;
    if (d.moved) {
      view.current.tx = d.tx + dx;
      view.current.ty = d.ty + dy;
      clampView();
      applyView();
    }
  };

  const onPointerUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    const viewport = viewportRef.current;
    const m = metaRef.current;
    if (!d || d.moved || !viewport || !m || !clickRef.current) return;
    // A stationary press is a click — hand the world coordinate to the parent
    // (unused today; the enemy-base marker feature places markers with this).
    const rect = viewport.getBoundingClientRect();
    const { tx, ty, s } = view.current;
    const px = (e.clientX - rect.left - tx) / s;
    const py = (e.clientY - rect.top - ty) / s;
    clickRef.current(imageToWorld(px, py, m));
  };

  return (
    <div
      ref={viewportRef}
      className={`live-map-viewport${dimmed ? " dimmed" : ""}${placing ? " placing" : ""}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
    >
      {!imageUrl || !meta ? (
        <div className="live-map-pending">waiting for the server map…</div>
      ) : (
        <div
          ref={worldRef}
          className="live-map-world"
          style={{ width: meta.imageWidth, height: meta.imageHeight }}
        >
          <img
            className="live-map-img"
            src={imageUrl}
            width={meta.imageWidth}
            height={meta.imageHeight}
            alt="server map"
            draggable={false}
          />
          {overlayUrl && <RustmapsOverlay meta={meta} url={overlayUrl} />}
          {showGrid && <GridOverlay meta={meta} />}
          {layers.map((layer) => {
            if (!layer.visible) return null;
            const pts = layer.items.map((item) => ({
              item,
              ...worldToImage(item.world.x, item.world.y, meta),
            }));
            const markerEl = ({ item, px, py }: (typeof pts)[number]) => (
              <div
                key={`${layer.id}:${item.id}`}
                className={`mm mm-${item.kind}${item.dead ? " dead" : ""}${
                  item.jump ? " jump" : ""
                }`}
                style={{ left: px, top: py }}
                title={item.title}
                // Clickable markers swallow the press so it never starts
                // a drag / fires onMapClick (the zoom buttons' idiom).
                onPointerDown={item.onClick ? (e) => e.stopPropagation() : undefined}
                onPointerUp={
                  item.onClick
                    ? (e) => {
                        e.stopPropagation();
                        item.onClick?.();
                      }
                    : undefined
                }
              >
                {item.label && <span className="mm-label">{item.label}</span>}
              </div>
            );
            if (!layer.cluster) return pts.map(markerEl);
            // Greedy screen-space stacking, anchored on the first item seen in
            // range; groups re-form on zoom steps (scale is React state).
            const radius = CLUSTER_SCREEN_PX / scale;
            const groups: { px: number; py: number; members: typeof pts }[] = [];
            for (const p of pts) {
              const g = groups.find((c) => Math.hypot(c.px - p.px, c.py - p.py) < radius);
              if (g) g.members.push(p);
              else groups.push({ px: p.px, py: p.py, members: [p] });
            }
            return groups.map((g) =>
              g.members.length === 1 ? (
                markerEl(g.members[0])
              ) : (
                <div
                  key={`${layer.id}:cluster:${g.members[0].item.id}`}
                  className="mm mm-vendy-cluster"
                  style={{ left: g.px, top: g.py }}
                  title={`${g.members.length} shops`}
                  onPointerDown={(e) => e.stopPropagation()}
                  onPointerUp={(e) => {
                    e.stopPropagation();
                    onClusterClick?.(g.members.map((p) => p.item));
                  }}
                >
                  {g.members.length}
                </div>
              ),
            );
          })}
        </div>
      )}
    </div>
  );
};

export default LiveMap;
