import { createViewer } from "./engine/index.js";
import type {
  CameraEntity,
  CameraHud,
  CameraInfo,
  CameraView,
  CameraWorld,
  CharacterBody,
  SessionState,
  TreesMessage,
  Vec3,
} from "./cameraTypes";

// The ONLY file that calls into the engine. The engine is plain JavaScript
// written in parallel with this page; every call goes through here so a change
// to its surface is a change to this file (and engine.d.ts), and the rest of
// the page only sees the typed CameraViewer below.

export interface EngineHealth {
  /** Drawing on the CPU: graphics acceleration is off in the browser. */
  software: boolean;
  /** Map file download progress, null when not downloading. */
  mapLoad: { loaded: number; total: number } | null;
  /** How smoothly the page runs: frames a second, the longest wait between two
   *  frames in the last second (ms), and models still being fetched. Null until
   *  the engine has measured a full second. */
  pace: { fps: number; slowest: number; loading: number } | null;
}

export interface CameraViewerHost {
  canvas: HTMLCanvasElement;
  labelsCanvas: HTMLCanvasElement;
  sendInput(buttons: number, x: number, y: number): void;
  onHud(hud: CameraHud): void;
  onMoved(pos: Vec3): void;
  onHealth(health: EngineHealth): void;
}

export interface CameraViewer {
  setWorld(world: CameraWorld): void;
  applyInfo(info: CameraInfo): void;
  applyView(view: CameraView): void;
  applyTrees(msg: TreesMessage): void;
  setStatus(state: SessionState): void;
  setBody(body: CharacterBody | null): void;
  addStored(list: CameraEntity[]): void;
  remove(ids: number[]): void;
  setFreeCam(on: boolean): void;
  flyTo(x: number, z: number): void;
  setSpeed(mps: number): void;
  resize(): void;
  dispose(): void;
}

// Production loads straight from Facepunch (owner decision 2026-12-11, see
// docs/camera.md): our servers never proxy or store the models. The override
// exists for offline work against node-bot/camera/dev/devServer.js.
const ASSET_BASE: string =
  import.meta.env.VITE_CAMERA_ASSET_BASE || "https://files.facepunch.com/rustplus/";
// three's KTX2 transcoder (js + wasm), copied into web/public/basis/ from
// node_modules/three/examples/jsm/libs/basis at the pinned three version.
// The engine's own default is jsDelivr, which the CSP does not allow.
const BASIS_PATH = "/basis/";

const logRejection = (what: string) => (err: unknown) => console.error(`camera engine ${what}:`, err);

export const createCameraViewer = (host: CameraViewerHost): CameraViewer => {
  let lastHealth = "";
  const v = createViewer({
    canvas: host.canvas,
    labelsCanvas: host.labelsCanvas,
    assetBase: ASSET_BASE,
    basisPath: BASIS_PATH,
    // A real file, not three's blob worker: the site's CSP forbids what the
    // transcoder needs, and only a worker with its own URL can be given its own
    // policy (engine/ktx2.js, nginx.conf.template).
    ktx2WorkerUrl: `${BASIS_PATH}ktx2-worker.js`,
    sendInput: host.sendInput,
    onHud: (hud) =>
      host.onHud({
        mode: hud.mode,
        stat: hud.stat,
        keysHtml: hud.keysHtml,
        warn: hud.warn,
        speed: hud.speed,
        pointerLocked: hud.pointerLocked,
      }),
    onMoved: (p) => host.onMoved([p.x, p.y, p.z]),
    // Stats arrive twice a second; only a change in what the page shows
    // reaches React.
    onStats: (s) => {
      const map = s.map;
      const health: EngineHealth = {
        software: !!s.software,
        mapLoad: map && map.state === "downloading" ? { loaded: map.loaded, total: map.total } : null,
        pace: s.fps ? { fps: s.fps, slowest: s.slowest ?? 0, loading: s.models?.pending ?? 0 } : null,
      };
      const key = JSON.stringify(health);
      if (key === lastHealth) return;
      lastHealth = key;
      host.onHealth(health);
    },
  });
  // The test harness reads the engine's own counts through this; dev server only.
  if (import.meta.env.DEV) (window as unknown as { __cameraDebug?: unknown }).__cameraDebug = (v as { debug?: unknown }).debug;
  return {
    setWorld: (world) => v.setWorld(world),
    applyInfo: (info) => v.applyInfo(info),
    applyView: (view) => void v.applyView(view).catch(logRejection("view")),
    applyTrees: (msg) => v.applyTrees(msg),
    setStatus: (state) => v.setStatus(state.status),
    setBody: (body) => v.setBody(body),
    addStored: (list) => void v.addEntities(list, { saved: true }).catch(logRejection("stored entities")),
    remove: (ids) => v.removeEntities(ids),
    setFreeCam: (on) => v.setFreeCam(on),
    flyTo: (x, z) => void v.flyTo(x, z).catch(logRejection("flyTo")),
    setSpeed: (mps) => v.setSpeed(mps),
    resize: () => v.resize(),
    dispose: () => v.dispose(),
  };
};
