import React, { useCallback, useEffect, useMemo, useRef } from "react";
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
// here — hover/click come free, which the future enemy-base marker layer
// ("enemy-base" kind + onMapClick → imageToWorld, already plumbed) will need.

export type MarkerKind =
  | "teammate"
  | "event-heli"
  | "event-cargo"
  | "monument"
  | "vendy"; // future: "enemy-base"

export interface MapMarkerItem {
  id: string;
  world: WorldPoint;
  kind: MarkerKind;
  label?: string;
  title?: string; // hover tooltip
  dead?: boolean; // teammate skull styling
}

export interface MarkerLayerSpec {
  id: string;
  visible: boolean;
  items: MapMarkerItem[];
}

interface LiveMapProps {
  imageUrl: string | null;
  meta: MapMeta | null;
  layers: MarkerLayerSpec[];
  showGrid?: boolean;
  dimmed?: boolean; // bot offline — keep the last picture but mute it
  onMapClick?: (world: WorldPoint) => void;
}

const MAX_ZOOM_OVER_FIT = 8;
const CLICK_SLOP_PX = 4;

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

const LiveMap: React.FC<LiveMapProps> = ({ imageUrl, meta, layers, showGrid, dimmed, onMapClick }) => {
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

  const applyView = useCallback(() => {
    const world = worldRef.current;
    if (!world) return;
    const { tx, ty, s } = view.current;
    world.style.transform = `translate(${tx}px, ${ty}px) scale(${s})`;
    world.style.setProperty("--marker-scale", String(1 / s));
  }, []);

  const fitToViewport = useCallback(() => {
    const viewport = viewportRef.current;
    const m = metaRef.current;
    if (!viewport || !m) return;
    const fit = Math.min(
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
      applyView();
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      observer.disconnect();
      viewport.removeEventListener("wheel", onWheel);
    };
  }, [applyView, fitToViewport]);

  // Zoom about the viewport center — the +/- buttons (wheel zooms about the
  // cursor instead).
  const zoomBy = useCallback(
    (factor: number) => {
      const viewport = viewportRef.current;
      if (!viewport) return;
      const { tx, ty, s, fit } = view.current;
      const next = Math.min(fit * MAX_ZOOM_OVER_FIT, Math.max(fit, s * factor));
      if (next === s) return;
      const cx = viewport.clientWidth / 2;
      const cy = viewport.clientHeight / 2;
      view.current.tx = cx - ((cx - tx) * next) / s;
      view.current.ty = cy - ((cy - ty) * next) / s;
      view.current.s = next;
      applyView();
    },
    [applyView],
  );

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
      className={`live-map-viewport${dimmed ? " dimmed" : ""}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onDoubleClick={fitToViewport}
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
          {showGrid && <GridOverlay meta={meta} />}
          {layers.map((layer) =>
            !layer.visible
              ? null
              : layer.items.map((item) => {
                  const { px, py } = worldToImage(item.world.x, item.world.y, meta);
                  return (
                    <div
                      key={`${layer.id}:${item.id}`}
                      className={`mm mm-${item.kind}${item.dead ? " dead" : ""}`}
                      style={{ left: px, top: py }}
                      title={item.title}
                    >
                      {item.label && <span className="mm-label">{item.label}</span>}
                    </div>
                  );
                }),
          )}
        </div>
      )}
      {imageUrl && meta && (
        <div className="lv-zoom" onPointerDown={(e) => e.stopPropagation()}>
          <button type="button" aria-label="zoom in" onClick={() => zoomBy(1.4)}>
            +
          </button>
          <button type="button" aria-label="zoom out" onClick={() => zoomBy(1 / 1.4)}>
            −
          </button>
        </div>
      )}
    </div>
  );
};

export default LiveMap;
