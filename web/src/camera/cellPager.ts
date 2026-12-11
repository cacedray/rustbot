import type { CameraIndex, CameraEntity, StoredCell, TreeMeta } from "./cameraTypes";
import type { CameraViewer } from "./cameraViewer";
import { CELL_M, cellDistance, cellIdAt, cellsWithin, gridSizeOf, storedEntityId } from "./cells";

// Pages the remembered world in and out around the view (docs/camera.md 5):
// cells within 250 m are requested, cells beyond 400 m are dropped. The gap is
// hysteresis, so flying back and forth along a border does not reload a cell
// on every step.
//
// It also owns the rule that NOTHING THE CAMERA HAS SEEN LEAVES THE PICTURE
// just because the camera looked away. The game lists an object while it is in
// the camera's sight and takes it off the list afterwards; the engine drops
// what the game drops. So every object the game takes away is put straight
// back as a kept copy (`keep`), the same way a stored one is drawn. Turn a
// camera all the way round, switch to free cam, and the whole surrounding is
// there. Kept copies belong to their 100 m cell and leave with it.
//
// One object must never be drawn twice. The engine keys entities by id, live
// ids and copy ids differ, so this dedupes the way the store does
// (docs/camera.md 4.4): by prefab and position rounded to 0.1 m. While the
// camera shows an object its copy is removed; a stored cell arriving later
// skips what is live or already kept.

export const LOAD_RADIUS_M = 250;
export const DROP_RADIUS_M = 400;
const MAX_IDS_PER_REQUEST = 64; // the server's per-frame limit
// Kept copies get ids below every stored id (cells.ts: stored ids are
// -(cell * 5000 + i + 1), far above this).
const KEPT_ID_BASE = -1e12;

const r1 = (v: number) => Math.round(v * 10) / 10;
export const entityKey = (e: { prefab: number; p: number[] }): string =>
  `${e.prefab}@${r1(e.p[0])},${r1(e.p[1])},${r1(e.p[2])}`;

interface Copy {
  id: number;
  cell: number;
  /** Kept from this session's camera, not read from the store. */
  kept: boolean;
}

export interface ViewDelta {
  all?: boolean;
  ents?: CameraEntity[];
  removed?: number[];
}

export class CellPager {
  private size = 0;
  private wipe: string | null = null;
  private known = new Set<number>(); // cells the index says hold data
  private loaded = new Set<number>(); // cells read from the store
  private pending = new Set<number>();
  private pos: { x: number; z: number } | null = null;
  private treeMeta: TreeMeta | null = null;
  private copies = new Map<string, Copy>(); // key -> the copy the engine draws
  private cellKeys = new Map<number, Set<string>>(); // cell -> keys of its copies
  private live = new Map<number, { key: string; ent: CameraEntity }>(); // what the camera lists right now
  private liveKeys = new Map<string, number>(); // key -> how many live objects have it
  private keptFor = new Map<number, { key: string; id: number }>(); // live id -> the copy kept when it left
  private nextKeptId = KEPT_ID_BASE;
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
    for (const id of this.shownCells()) if (!this.known.has(id)) this.drop(id);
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

  /** A view from the camera, BEFORE the engine gets it. What the game takes
   *  off its list is kept as a copy; what it lists replaces its copy. */
  noteView(v: ViewDelta): void {
    const ents = v.ents ?? [];
    const lost: number[] = [...(v.removed ?? [])];
    if (v.all) {
      const listed = new Set(ents.map((e) => e.id));
      for (const id of this.live.keys()) if (!listed.has(id)) lost.push(id);
    }
    const kept: CameraEntity[] = [];
    for (const id of lost) {
      const rec = this.live.get(id);
      if (!rec) continue;
      this.live.delete(id);
      this.unlive(rec.key);
      const copy = this.keep(rec.key, rec.ent);
      if (copy) {
        kept.push(copy);
        this.keptFor.set(id, { key: rec.key, id: copy.id });
      }
    }
    const gone: number[] = [];
    for (const e of ents) {
      if (e.player || !e.p) continue;
      const key = entityKey(e);
      // Back in sight, maybe somewhere else (an animal, a vehicle): the copy
      // left where it was last seen goes, wherever the object is now.
      const left = this.keptFor.get(e.id);
      if (left) {
        this.keptFor.delete(e.id);
        const old = this.copies.get(left.key);
        if (old && old.id === left.id) {
          gone.push(old.id);
          this.forgetCopy(left.key, old);
        }
      }
      const prev = this.live.get(e.id);
      if (prev && prev.key !== key) this.unlive(prev.key); // it moved
      if (!prev || prev.key !== key) this.liveKeys.set(key, (this.liveKeys.get(key) ?? 0) + 1);
      this.live.set(e.id, { key, ent: prev && prev.key === key ? { ...prev.ent, ...e } : e });
      const copy = this.copies.get(key);
      if (copy) {
        gone.push(copy.id);
        this.forgetCopy(key, copy);
      }
    }
    if (gone.length) this.viewer.remove(gone);
    if (kept.length) this.viewer.addStored(kept);
  }

  /** The live session ended. The engine still holds what the camera listed
   *  last, under live ids nobody will ever take back: swap each for a kept
   *  copy, so the area stays and pages out with its cell like the rest. */
  clearLive(): void {
    if (!this.live.size) return;
    const ids: number[] = [];
    const kept: CameraEntity[] = [];
    for (const [id, rec] of this.live) {
      ids.push(id);
      this.unlive(rec.key);
      const copy = this.keep(rec.key, rec.ent);
      if (copy) kept.push(copy);
    }
    this.live.clear();
    this.liveKeys.clear();
    this.keptFor.clear(); // ids mean nothing in the next session
    this.viewer.remove(ids);
    if (kept.length) this.viewer.addStored(kept);
  }

  receive(cells: StoredCell[]): void {
    for (const cell of cells) {
      this.pending.delete(cell.id);
      // Read again: the store's copies go, what this session kept stays.
      if (this.loaded.has(cell.id)) this.dropCopies(cell.id, false);
      // Too far by the time it arrived: not worth drawing just to drop it.
      if (this.pos && cellDistance(cell.id, this.pos.x, this.pos.z, this.size) > DROP_RADIUS_M) continue;
      const ents: CameraEntity[] = [];
      (cell.ents ?? []).forEach((e, i) => {
        if (!e.p) return;
        const key = entityKey(e);
        if (this.liveKeys.has(key) || this.copies.has(key)) return;
        const id = storedEntityId(cell.id, i);
        this.addCopy(key, { id, cell: cell.id, kept: false });
        ents.push({ ...e, id });
      });
      if (ents.length) this.viewer.addStored(ents);
      this.loaded.add(cell.id);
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

  private unlive(key: string): void {
    const n = (this.liveKeys.get(key) ?? 0) - 1;
    if (n > 0) this.liveKeys.set(key, n);
    else this.liveKeys.delete(key);
  }

  /** The copy to draw for an object the camera no longer lists, or null when
   *  it is not worth one (still listed under another id, already kept, or so
   *  far from the view that its cell would be dropped at once; the store has
   *  it and loads it on the way back). */
  private keep(key: string, ent: CameraEntity): CameraEntity | null {
    if (!this.size || this.liveKeys.has(key) || this.copies.has(key)) return null;
    const cell = cellIdAt(ent.p[0], ent.p[2], this.size);
    if (this.pos && cellDistance(cell, this.pos.x, this.pos.z, this.size) > DROP_RADIUS_M) return null;
    const id = this.nextKeptId--;
    this.addCopy(key, { id, cell, kept: true });
    return { ...ent, id };
  }

  private addCopy(key: string, copy: Copy): void {
    this.copies.set(key, copy);
    let keys = this.cellKeys.get(copy.cell);
    if (!keys) this.cellKeys.set(copy.cell, (keys = new Set()));
    keys.add(key);
  }

  private forgetCopy(key: string, copy: Copy): void {
    this.copies.delete(key);
    const keys = this.cellKeys.get(copy.cell);
    if (!keys) return;
    keys.delete(key);
    if (!keys.size) this.cellKeys.delete(copy.cell);
  }

  /** Cells with anything in the picture: read from the store, or holding kept copies. */
  private shownCells(): number[] {
    return [...new Set([...this.loaded, ...this.cellKeys.keys()])];
  }

  private update(): void {
    if (!this.pos || !this.size) return;
    const { x, z } = this.pos;
    for (const id of this.shownCells()) {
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

  /** Takes a cell's copies out of the picture: all of them, or only the ones read from the store. */
  private dropCopies(cell: number, keptToo: boolean): void {
    const ids: number[] = [];
    for (const key of [...(this.cellKeys.get(cell) ?? [])]) {
      const copy = this.copies.get(key);
      if (!copy || (copy.kept && !keptToo)) continue;
      ids.push(copy.id);
      this.forgetCopy(key, copy);
    }
    if (ids.length) this.viewer.remove(ids);
  }

  private drop(id: number): void {
    this.dropCopies(id, true);
    this.loaded.delete(id);
    this.viewer.applyTrees({ meta: this.meta(), cells: [], dropped: [id] });
  }

  dropAll(): void {
    for (const id of this.shownCells()) this.drop(id);
    this.pending.clear();
  }
}
