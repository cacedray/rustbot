import React, { useMemo } from "react";
import LiveMap, { MarkerLayerSpec } from "../dashboard/LiveMap";
import type { MapMeta } from "../../services/dashboardService";
import type { CameraIndex, Vec3 } from "../../camera/cameraTypes";
import { CELL_M, cellMapOrigin, gameToMap, mapToGame } from "../../camera/cells";
import { isHiddenMonument, isUnderwaterLab, monumentName, UNDERWATER_LAB_NAME } from "../../utils/monumentNames";

// The overview: the dashboard's map picture and transform, with the areas the
// store holds shaded by how recently they were seen, the known cameras, and
// where the 3D view is. A click on the map flies the free camera there.

const HOUR = 3600_000;
const DAY = 24 * HOUR;

// Recency buckets rather than a continuous ramp: three steps read at a glance
// on a busy map, a gradient does not.
const ageClass = (seenAt: number, now: number) =>
  now - seenAt < HOUR ? "fresh" : now - seenAt < DAY ? "day" : "old";

interface CellOverlayProps {
  meta: MapMeta;
  cells: Record<string, { seenAt: number }>;
  now: number;
}

// Same placement trick as the dashboard's grid: an SVG over the playable
// square whose viewBox is in map metres, y flipped (north is up on screen).
const CellOverlay: React.FC<CellOverlayProps> = ({ meta, cells, now }) => {
  const { mapSize, oceanMargin, imageWidth, imageHeight } = meta;
  return (
    <svg
      className="cam-cells"
      style={{ left: oceanMargin, top: oceanMargin }}
      width={imageWidth - 2 * oceanMargin}
      height={imageHeight - 2 * oceanMargin}
      viewBox={`0 0 ${mapSize} ${mapSize}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {Object.entries(cells).map(([id, c]) => {
        const o = cellMapOrigin(Number(id), mapSize);
        return (
          <rect
            key={id}
            className={ageClass(c.seenAt, now)}
            x={o.x}
            y={mapSize - o.y - CELL_M}
            width={CELL_M}
            height={CELL_M}
          />
        );
      })}
    </svg>
  );
};

interface CameraOverviewProps {
  meta: MapMeta | null;
  imageUrl: string | null;
  index: CameraIndex | null;
  viewPos: Vec3 | null;
  heading: number | null;
  onFly: (x: number, z: number) => void;
  onPickCamera: (id: string) => void;
}

const CameraOverview: React.FC<CameraOverviewProps> = ({
  meta,
  imageUrl,
  index,
  viewPos,
  heading,
  onFly,
  onPickCamera,
}) => {
  const size = index?.world?.size ?? meta?.mapSize ?? null;
  // No picture (bot stopped): a plain square of the store's own map size, so
  // the stored areas can still be found and clicked.
  const shownMeta = useMemo<MapMeta | null>(
    () =>
      meta ??
      (size
        ? {
            mapVersion: "",
            mapSize: size,
            imageWidth: 1000,
            imageHeight: 1000,
            oceanMargin: 0,
            background: null,
            monuments: [],
          }
        : null),
    [meta, size],
  );

  const layers = useMemo<MarkerLayerSpec[]>(() => {
    if (!shownMeta || !size) return [];
    const list: MarkerLayerSpec[] = [
      {
        id: "monuments",
        visible: true,
        items: shownMeta.monuments
          .filter((m) => !isHiddenMonument(m.token))
          .map((m, i) => ({
            id: `${m.token}:${i}`,
            world: { x: m.x, y: m.y },
            kind: isUnderwaterLab(m.token) ? ("lab" as const) : ("monument" as const),
            label: isUnderwaterLab(m.token) ? UNDERWATER_LAB_NAME : monumentName(m.token),
          })),
      },
      {
        id: "cameras",
        visible: true,
        items: (index?.cameras ?? []).map((c) => ({
          id: c.id,
          world: gameToMap(c.pos[0], c.pos[2], size),
          kind: c.kind === "drone" ? ("drone" as const) : ("camera" as const),
          label: c.id,
          title: `${c.id}: click to put this ID in the box`,
          onClick: () => onPickCamera(c.id),
        })),
      },
    ];
    if (viewPos) {
      list.push({
        id: "view",
        visible: true,
        items: [
          {
            id: "view",
            world: gameToMap(viewPos[0], viewPos[2], size),
            kind: "view",
            title: "Where the 3D view is",
            heading: heading ?? undefined,
            jump: true,
          },
        ],
      });
    }
    return list;
  }, [shownMeta, size, index, viewPos, heading, onPickCamera]);

  if (!shownMeta || !size) {
    return <div className="live-map-pending">The overview appears once something has been seen.</div>;
  }

  return (
    <LiveMap
      imageUrl={imageUrl}
      meta={shownMeta}
      layers={layers}
      allowBlank
      overlay={<CellOverlay meta={shownMeta} cells={index?.cells ?? {}} now={Date.now()} />}
      onMapClick={(w) => {
        const g = mapToGame(w.x, w.y, size);
        onFly(g.x, g.z);
      }}
    />
  );
};

export default CameraOverview;
