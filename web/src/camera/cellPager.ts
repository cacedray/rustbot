import type { CameraIndex, CameraEntity, StoredCell, TreeMeta } from "./cameraTypes";
import type { CameraViewer } from "./cameraViewer";
import { CELL_M, cellDistance, cellsWithin, gridSizeOf, storedEntityId } from "./cells";

// Pages the remembered world in and out around the view (docs/camera.md 5):
// cells within 250 m are requested, cells beyond 400 m are dropped. The gap is
// hysteresis, so flying back and forth along a border does not reload a cell
// on every step.
//
// Stored cells stay loaded while a camera is live; unloading whatever the live
// stream covers would need to know which cells it covers, which the protocol
// does not say. The engine keys entities by id, and stored copies have
// synthetic ids, so the same object seen live and stored would draw twice (and
// a door opened since would show both ways). So this dedupes the way the store
// does (docs/camera.md 4.4): by prefab and position rounded to 0.1 m. A live
// object removes its stored copy, and a stored copy of something already seen
// live this session is never added.

export const LOAD_RADIUS_M = 250;
export const DROP_RADIUS_M = 400;
const MAX_IDS_PER_REQUEST = 64; // the server's per-frame limit
// Live keys are only a filter for incoming stored cells; past this many (a long
// session with lots of moving things) starting over costs a few duplicates.
const MAX_LIVE_KEYS = 50000;

const r1 = (v: number) => Math.round(v * 10) / 10;
export const entityKey = (e: { prefab: number; p: number[] }): string =>
  `${e.prefab}@${r1(e.p[0])},${r1(e.p[1])},${r1(e.p[2])}`;

export class CellPager {
  private size = 0;
  private wipe: string | null = null;
  private known = new Set<number>(); // cells the index says hold data
  private loaded = new Map<number, number[]>(); // cell -> entity ids handed to the engine
  private pending = new Set<number>();
  private pos: { x: number; z: number } | null = null;
  private treeMeta: TreeMeta | null = null;
  private storedByKey = new Map<string, number>(); // key -> stored entity id
  private liveKeys = new Set<string>();
  private viewer: CameraViewer;
  private request: (ids: number[]) => boolean;

  constructor(viewer: CameraViewer, request: (ids: number[]) => boolean) {
    this.viewer = viewer;
    this.request = request;
  }

  /** The live tree stream's grid parameters, reused for stored trees. */
  noteTreeMeta(meta: TreeMeta): void {
    this.treeMeta = meta;
  }

  /** A full index (on connect and after a forget). Cells it no longer lists
   *  are gone from the store and leave the picture too. */
  setIndex(index: CameraIndex): void {
    const size = index.world?.size ?? 0;
    const wipe = index.wipe ?? null;
    if (size !== this.size || wipe !== this.wipe) this.dropAll();
    this.size = size;
    this.wipe = wipe;
    this.known = new Set(Object.keys(index.cells ?? {}).map(Number));
    for (const id of [...this.loaded.keys()]) if (!this.known.has(id)) this.drop(id);
    this.update();
  }

  /** An index delta while live: new cells become eligible for loading. */
  addKnown(ids: number[]): void {
    for (const id of ids) this.known.add(id);
    this.update();
  }

  setPosition(x: number, z: number): void {
    this.pos = { x, z };
    this.update();
  }

  /** Requests in flight are lost with the socket; ask again on the next one. */
  resetPending(): void {
    this.pending.clear();
  }

  /** Entities from a live view: each replaces its stored copy, if loaded. */
  noteLive(ents: CameraEntity[]): void {
    const gone: number[] = [];
    if (this.liveKeys.size > MAX_LIVE_KEYS) this.liveKeys.clear();
    for (const e of ents) {
      if (e.player || !e.p) continue;
      const key = entityKey(e);
      this.liveKeys.add(key);
      const id = this.storedByKey.get(key);
      if (id !== undefined) {
        gone.push(id);
        this.storedByKey.delete(key);
      }
    }
    if (gone.length) this.viewer.remove(gone);
  }

  /** The live session ended: stored copies may be used for everything again. */
  clearLive(): void {
    this.liveKeys.clear();
  }

  receive(cells: StoredCell[]): void {
    for (const cell of cells) {
      this.pending.delete(cell.id);
      if (this.loaded.has(cell.id)) this.drop(cell.id);
      // Too far by the time it arrived: not worth drawing just to drop it.
      if (this.pos && cellDistance(cell.id, this.pos.x, this.pos.z, this.size) > DROP_RADIUS_M) continue;
      const ents: CameraEntity[] = [];
      (cell.ents ?? []).forEach((e, i) => {
        if (!e.p) return;
        const key = entityKey(e);
        if (this.liveKeys.has(key)) return;
        const id = storedEntityId(cell.id, i);
        this.storedByKey.set(key, id);
        ents.push({ ...e, id });
      });
      if (ents.length) this.viewer.addStored(ents);
      this.loaded.set(
        cell.id,
        ents.map((e) => e.id),
      );
      if (cell.trees) {
        this.viewer.applyTrees({
          meta: this.meta(),
          cells: [{ index: cell.id, ...cell.trees }],
          dropped: [],
        });
      }
    }
  }

  private meta(): TreeMeta {
    return this.treeMeta ?? { cellSize: CELL_M, gridSize: gridSizeOf(this.size), radius: 0 };
  }

  private update(): void {
    if (!this.pos || !this.size) return;
    const { x, z } = this.pos;
    for (const id of [...this.loaded.keys()]) {
      if (cellDistance(id, x, z, this.size) > DROP_RADIUS_M) this.drop(id);
    }
    const want = cellsWithin(this.known, x, z, LOAD_RADIUS_M, this.size).filter(
      (id) => !this.loaded.has(id) && !this.pending.has(id),
    );
    // Nearest first, so the area under the view fills in before its edges.
    want.sort((a, b) => cellDistance(a, x, z, this.size) - cellDistance(b, x, z, this.size));
    for (let i = 0; i < want.length; i += MAX_IDS_PER_REQUEST) {
      const chunk = want.slice(i, i + MAX_IDS_PER_REQUEST);
      if (!this.request(chunk)) return; // socket not open; retried on the next move
      for (const id of chunk) this.pending.add(id);
    }
  }

  private drop(id: number): void {
    const ids = this.loaded.get(id);
    this.loaded.delete(id);
    if (ids?.length) this.viewer.remove(ids);
    this.viewer.applyTrees({ meta: this.meta(), cells: [], dropped: [id] });
  }

  dropAll(): void {
    for (const id of [...this.loaded.keys()]) this.drop(id);
    this.pending.clear();
  }
}
