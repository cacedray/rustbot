import { MapMeta } from "../services/dashboardService";
import type { GameTimeInfo } from "../services/dashboardService";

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

// --- in-game clock (AppTime cache from the snapshot) --------------------
// Mirror of node-bot/rustplus/gameClock.js — keep the two in step.
//
// Rust warps the clock with `timeScale` instead of running a uniform cycle, so
// dayLengthMinutes/24 is NOT the real minutes per in-game hour. Measured on
// prod: dayLengthMinutes 80 with timeScale ~0.5 through the day, i.e. the
// daylight stretch alone takes ~82 real minutes. Ignoring it made this page
// run the clock about twice too fast between refreshes (and snap back on each
// one) and under-report dusk by the same factor.
export const realMinutesPerGameHour = (t: GameTimeInfo): number => {
  const dayLen = t.dayLengthMinutes > 0 ? t.dayLengthMinutes : 60;
  const scale = t.timeScale && t.timeScale > 0 ? t.timeScale : 1;
  return dayLen / 24 / scale;
};

// Extrapolate the in-game hour between 60s cache refreshes: elapsed real time
// is snapshot.now - fetchedAt (both node-side clocks). timeScale is a snapshot
// of the CURRENT rate, so this drifts across a sunrise/sunset boundary — the
// refresh corrects it well before that's visible.
export const gameHourNow = (t: GameTimeInfo, serverNowMs: number): number => {
  const realElapsedMin = Math.max(0, serverNowMs - t.fetchedAt) / 60000;
  const advanced = realElapsedMin / realMinutesPerGameHour(t);
  return (t.time + advanced) % 24;
};

export const fmtGameClock = (hour: number): string => {
  const h = Math.floor(hour);
  const m = Math.floor((hour % 1) * 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
};

// "dusk in 21m" / "dawn in 8m" — REAL minutes until sunset/sunrise. Both
// targets sit inside the current day/night stretch, which is what makes the
// instantaneous timeScale the right rate to use.
export const duskNote = (t: GameTimeInfo, hour: number): string => {
  const isDay = hour >= t.sunrise && hour < t.sunset;
  const target = isDay ? t.sunset : t.sunrise;
  const gameHoursLeft = (target - hour + 24) % 24;
  const realMin = Math.max(1, Math.round(gameHoursLeft * realMinutesPerGameHour(t)));
  return `${isDay ? "dusk" : "dawn"} in ${realMin}m`;
};

// "12.4k" style for the TC material line.
export const fmtQty = (n: number): string =>
  n >= 10000
    ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`
    : n >= 1000
      ? `${(n / 1000).toFixed(1)}k`
      : String(n);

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
