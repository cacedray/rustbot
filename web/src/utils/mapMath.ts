import { MapMeta } from "../services/dashboardService";

// Rust map geometry. The map JPEG pads the playable square with an ocean
// margin on every side, so world [0, mapSize] spans image
// [oceanMargin, imageDim - oceanMargin] — and the image's y axis points DOWN
// while world y points UP.

export interface ImagePoint {
  px: number;
  py: number;
}

export interface WorldPoint {
  x: number;
  y: number;
}

export const worldToImage = (wx: number, wy: number, meta: MapMeta): ImagePoint => {
  const spanX = meta.imageWidth - 2 * meta.oceanMargin;
  const spanY = meta.imageHeight - 2 * meta.oceanMargin;
  return {
    px: meta.oceanMargin + (wx / meta.mapSize) * spanX,
    py: meta.imageHeight - meta.oceanMargin - (wy / meta.mapSize) * spanY,
  };
};

// Inverse of worldToImage — the click→world plumbing for placing custom
// markers (future enemy-base feature).
export const imageToWorld = (px: number, py: number, meta: MapMeta): WorldPoint => {
  const spanX = meta.imageWidth - 2 * meta.oceanMargin;
  const spanY = meta.imageHeight - 2 * meta.oceanMargin;
  return {
    x: ((px - meta.oceanMargin) / spanX) * meta.mapSize,
    y: ((meta.imageHeight - meta.oceanMargin - py) / spanY) * meta.mapSize,
  };
};

// Port of node-bot/rustplus/mapCoords.js (keep in sync — grid labels must
// match the bot's chat announcements). Rust grids are always 150x150 world
// units; row 0 is the BOTTOM of the map, grid numbers count down from the top.
export const CELL_SIZE = 150;

// Column letter: A..Z, then AA, AB, ... (same continuation rule as the bot).
export const gridColumnLetter = (col: number): string =>
  (col > 25 ? "A" : "") + String.fromCharCode(65 + (col % 26));

export const gridRef = (x: number, y: number, mapSize: number): string => {
  const col = Math.floor(x / CELL_SIZE);
  const row = Math.floor(y / CELL_SIZE);
  const grids = Math.floor(mapSize / CELL_SIZE);
  return `${gridColumnLetter(col)}${grids - 1 - row}`;
};

// "G12" inside the playable square, "Top Left" style outside it (cargo on the
// ocean, deep-sea event).
export const positionLabel = (x: number, y: number, mapSize: number): string => {
  if (0 < x && x < mapSize && 0 < y && y < mapSize) return gridRef(x, y, mapSize);
  let pos = y < mapSize * 0.2 ? "Bottom" : y < mapSize * 0.8 ? "Middle" : "Top";
  pos += x < mapSize * 0.2 ? " Left" : x < mapSize * 0.8 ? " Middle" : " Right";
  return pos;
};

// "2h10m" / "35m" / "<1m" — the roster and event table both render durations
// from snapshot.now - ts (server clocks on both sides; immune to client skew).
export const fmtDuration = (ms: number): string => {
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return "<1m";
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h < 1) return `${m}m`;
  const d = Math.floor(h / 24);
  if (d >= 2) return `${d}d${h % 24}h`;
  return `${h}h${String(m).padStart(2, "0")}m`;
};
