// The store's cell grid (docs/camera.md 4.4): the game's own tree-cell grid,
// 100 m squares over the map, numbered row by row from the south-west corner.
//   id = floor((x + size/2) / 100) + gridSize * floor((z + size/2) / 100)
// Game coordinates are centred on 0; the dashboard map's are 0..size with the
// same axes, so converting between them is a shift by size/2.

export const CELL_M = 100;

export const gridSizeOf = (size: number): number => Math.ceil(size / CELL_M);

export const cellIdAt = (x: number, z: number, size: number): number => {
  const g = gridSizeOf(size);
  const col = Math.min(g - 1, Math.max(0, Math.floor((x + size / 2) / CELL_M)));
  const row = Math.min(g - 1, Math.max(0, Math.floor((z + size / 2) / CELL_M)));
  return col + g * row;
};

/** Game-coordinate centre of a cell. */
export const cellCenter = (id: number, size: number): { x: number; z: number } => {
  const g = gridSizeOf(size);
  const col = id % g;
  const row = Math.floor(id / g);
  return {
    x: col * CELL_M + CELL_M / 2 - size / 2,
    z: row * CELL_M + CELL_M / 2 - size / 2,
  };
};

/** South-west corner in dashboard map coordinates (0..size, y north). */
export const cellMapOrigin = (id: number, size: number): { x: number; y: number } => {
  const g = gridSizeOf(size);
  return { x: (id % g) * CELL_M, y: Math.floor(id / g) * CELL_M };
};

export const cellDistance = (id: number, x: number, z: number, size: number): number => {
  const c = cellCenter(id, size);
  return Math.hypot(c.x - x, c.z - z);
};

/** Of `ids`, those whose centre lies within `radius` m of (x, z). */
export const cellsWithin = (
  ids: Iterable<number>,
  x: number,
  z: number,
  radius: number,
  size: number,
): number[] => {
  const out: number[] = [];
  for (const id of ids) if (cellDistance(id, x, z, size) <= radius) out.push(id);
  return out;
};

export const gameToMap = (x: number, z: number, size: number) => ({ x: x + size / 2, y: z + size / 2 });
export const mapToGame = (mx: number, my: number, size: number) => ({ x: mx - size / 2, z: my - size / 2 });

/** Stored entities carry no id (ids change between sessions). The engine needs
 *  one to remove them again, so each gets a negative id derived from its cell
 *  and its place in it. Live ids are positive, so the two can never collide.
 *  5000 entities per cell is the store's own cap. */
export const MAX_ENTS_PER_CELL = 5000;
export const storedEntityId = (cellId: number, i: number): number =>
  -(cellId * MAX_ENTS_PER_CELL + i + 1);
