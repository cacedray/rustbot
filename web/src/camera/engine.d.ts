// Types for the plain-JavaScript camera engine (web/src/camera/engine/,
// ported from the working spike), checked against engine/index.js as of
// 2026-12-11. A pattern module rather than a sibling index.d.ts so this
// compiles without allowJs and without writing into the engine's directory.
// Only cameraViewer.ts imports it; keep it that way so a change to the
// engine's surface is a one-file fix.
//
// No imports or exports at the top level: that would make this file a module
// and turn the declaration below into an augmentation that matches nothing.

declare module "*/engine/index.js" {
  export interface EngineHud {
    mode: "free" | "drone" | "turn" | null;
    stat: string;
    keysHtml: string;
    warn: boolean;
    speed: number;
    pointerLocked: boolean;
    freeCam?: boolean;
    lidar?: number;
  }

  export interface EngineStats {
    entities?: number;
    trees?: number;
    /** Map file download: state is none | downloading | reading | ready | error. */
    map?: { state: string; loaded: number; total: number };
    /** The browser renders on the CPU (graphics acceleration off). */
    software?: boolean;
    /** Frames a second of the page itself, and the longest wait between two frames in the last second (ms). */
    fps?: number;
    slowest?: number;
    models?: { ok: number; pending: number; failed: number };
    hasScene?: boolean;
    err?: string;
    [key: string]: unknown;
  }

  export interface EngineHost {
    canvas: HTMLCanvasElement;
    raysCanvas?: HTMLCanvasElement;
    labelsCanvas?: HTMLCanvasElement;
    /** Where models, textures and clips are fetched from (trailing slash). */
    assetBase?: string;
    /** Where the KTX2 basis transcoder files are served (trailing slash). */
    basisPath?: string;
    /** The KTX2 transcoder worker as a same-origin file (scripts/build-ktx2-worker.mjs). Needed under the site's CSP. */
    ktx2WorkerUrl?: string;
    sendInput?(buttons: number, x: number, y: number): void;
    onHud?(hud: EngineHud): void;
    /** Every ~500 ms. */
    onStats?(stats: EngineStats): void;
    /** View position in game coordinates, after it moved 50 m since the last call. */
    onMoved?(pos: { x: number; y: number; z: number }): void;
  }

  export interface EngineViewer {
    setWorld(world: { levelUrl: string; size: number; buildDate?: unknown; branch?: unknown }): void;
    applyInfo(info: object): void;
    applyView(view: object): Promise<void>;
    applyTrees(msg: object): void;
    applyRays(msg: object): void;
    /** The session status string; "subscribed" and "simulated" count as live. */
    setStatus(status: string): void;
    setBody(body: object | null): void;
    /** Entities are keyed by `id`; saved ones survive a view that lists "all". */
    addEntities(list: object[], opts?: { saved?: boolean }): Promise<void>;
    removeEntities(ids: number[]): void;
    setFreeCam(on: boolean): void;
    flyTo(x: number, z: number): Promise<void>;
    setSpeed(mps: number): void;
    setLidar(percent: number): void;
    resize(): void;
    dispose(): void;
  }

  export function createViewer(host: EngineHost): EngineViewer;
}
