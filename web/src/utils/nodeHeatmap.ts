// Turn RustMaps' raw node-spawn PNG into an actual heat map.
//
// The source is a 5500x5500 stencil: hard-edged, fully-opaque speckle wherever a
// node can spawn. Drawn straight onto the map that reads as dense noise — you
// can see there is "something everywhere" but not where the good ground is.
//
// So we rebuild it as a density field:
//   1. draw the source into a small square canvas. The browser's own smoothing
//      averages each block of source pixels, which IS the bunching step: one
//      output cell = "what fraction of this patch can spawn a node".
//   2. blur that field slightly so neighbouring cells bleed together and the
//      blobs come out round instead of grid-shaped.
//   3. auto-scale against a high percentile (not the max, which a single hot
//      cell would blow out) so a sparse map and a dense one both use the full
//      ramp, then colour it.
// Upscaling the small field back over the map is what makes the edges smooth —
// the browser interpolates it for free.
//
// Done ONCE per map, producing a plain PNG. Doing this with CSS filters instead
// would re-run a large blur on every pan and zoom frame.

// Density grid resolution. Lower = chunkier, rounder blobs and a cheaper pass;
// higher = closer to the raw stencil. 640 over a 4500 world is ~7 world units
// per cell, a bit under a foundation.
const GRID = 640;
// Neighbourhood bleed, in cells (separable box blur, run twice ~ a gaussian).
const BLUR_CELLS = 2;
// Density that counts as "fully hot". A percentile rather than the max so one
// outlier cell cannot wash the whole map out.
const HOT_PERCENTILE = 0.97;
// ABOVE 1 on purpose. Nodes can spawn across most of the land, so the density
// histogram is broad and flat: measured on a live 4500 map, ~31% of cells carry
// nodes and the median live cell sits at ~38% of the hot reference. A gamma
// below 1 lifts that middle and the map disappears under one flat wash (0.72
// put HALF the live cells above 50% alpha). Above 1 collapses the low and mid
// range so only genuinely dense ground reads as hot — the point of a heat map.
const GAMMA = 1.5;
// Deep purple in the thin areas, a brighter violet in the dense ones. Both stops
// stay saturated on purpose — desaturating the low end made the layer read as
// shadow rather than as data.
//
// Purple rather than the original blue for two reasons: blue is the map's own
// water, so a blue wash over a coastline was ambiguous, and it collided with the
// water-well markers, which are deliberately cyan. Nothing else on the map is
// purple except the god-rock marker, and that carries a white ring so it still
// separates from the wash underneath it.
const COLD: [number, number, number] = [48, 18, 92];
const HOT: [number, number, number] = [149, 82, 226];
// Ceiling on the hottest cell. High enough to read as solid colour rather than
// a tint, low enough that monuments and roads still show through the densest
// ground instead of being painted over.
const MAX_ALPHA = 0.8;

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

/**
 * Get the source already reduced to the density grid.
 *
 * The straightforward `new Image()` route decodes the WHOLE 5500x5500 source
 * first — 30 megapixels, ~120MB of RGBA — on the main thread, before anything
 * is scaled down. That is what made the layer take ~20s to appear and look
 * broken. createImageBitmap decodes and resizes in one step off the main
 * thread, so the full-size bitmap never has to exist. The <img> path stays as
 * the fallback for browsers without it.
 */
async function decodeToGrid(
  srcUrl: string,
): Promise<{ source: CanvasImageSource; release: () => void } | null> {
  if (typeof createImageBitmap === "function") {
    try {
      const blob = await (await fetch(srcUrl)).blob(); // blob: URL, no network
      const bitmap = await createImageBitmap(blob, {
        resizeWidth: GRID,
        resizeHeight: GRID,
        resizeQuality: "high",
      });
      return { source: bitmap, release: () => bitmap.close() };
    } catch {
      /* not supported / decode refused — fall through */
    }
  }
  const img = await loadImage(srcUrl);
  return img ? { source: img, release: () => {} } : null;
}

// Separable box blur over a single-channel field, edge-clamped.
function blur(field: Float32Array, size: number, radius: number) {
  const tmp = new Float32Array(field.length);
  const span = radius * 2 + 1;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++) {
        const xx = Math.min(size - 1, Math.max(0, x + k));
        sum += field[y * size + xx];
      }
      tmp[y * size + x] = sum / span;
    }
  }
  for (let x = 0; x < size; x++) {
    for (let y = 0; y < size; y++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++) {
        const yy = Math.min(size - 1, Math.max(0, y + k));
        sum += tmp[yy * size + x];
      }
      field[y * size + x] = sum / span;
    }
  }
}

// Value at `p` of the non-empty cells. Empty cells are most of the map (ocean,
// monuments, roads) and would drag any percentile to zero.
function hotReference(field: Float32Array, p: number): number {
  const live: number[] = [];
  for (let i = 0; i < field.length; i++) if (field[i] > 0.001) live.push(field[i]);
  if (!live.length) return 0;
  live.sort((a, b) => a - b);
  return live[Math.min(live.length - 1, Math.floor(live.length * p))];
}

/**
 * Build the heat map. Returns a new blob URL the caller owns, or null if the
 * source could not be processed (the caller should fall back to the raw image).
 * Geometry is preserved exactly: square in, square out, same extent, so the
 * existing placement maths still applies.
 */
export async function toNodeHeatmap(srcUrl: string): Promise<string | null> {
  const decoded = await decodeToGrid(srcUrl);
  if (!decoded) return null;

  const canvas = document.createElement("canvas");
  canvas.width = GRID;
  canvas.height = GRID;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    decoded.release();
    return null;
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(decoded.source, 0, 0, GRID, GRID);
  decoded.release();

  const image = ctx.getImageData(0, 0, GRID, GRID);
  const px = image.data;

  // Alpha alone carries the density — the source's own colour is discarded.
  const density = new Float32Array(GRID * GRID);
  for (let i = 0, p = 3; i < density.length; i++, p += 4) density[i] = px[p] / 255;

  blur(density, GRID, BLUR_CELLS);

  const hot = hotReference(density, HOT_PERCENTILE);
  if (hot <= 0) return null; // nothing to draw

  for (let i = 0, p = 0; i < density.length; i++, p += 4) {
    const t = Math.min(1, density[i] / hot);
    if (t <= 0) {
      px[p + 3] = 0;
      continue;
    }
    const eased = Math.pow(t, GAMMA);
    px[p] = Math.round(COLD[0] + (HOT[0] - COLD[0]) * t);
    px[p + 1] = Math.round(COLD[1] + (HOT[1] - COLD[1]) * t);
    px[p + 2] = Math.round(COLD[2] + (HOT[2] - COLD[2]) * t);
    px[p + 3] = Math.round(255 * eased * MAX_ALPHA);
  }
  ctx.putImageData(image, 0, 0);

  return new Promise((resolve) => {
    canvas.toBlob((b) => resolve(b ? URL.createObjectURL(b) : null), "image/png");
  });
}
