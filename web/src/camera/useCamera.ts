import { RefObject, useCallback, useEffect, useRef, useState } from "react";
import type { TOKEN } from "../types";
import { CameraLink, CameraSocket } from "./cameraSocket";
import type { CameraHud, CameraIndex, CameraInfo, SessionState, Vec3 } from "./cameraTypes";
import { CameraViewer, EngineHealth, createCameraViewer } from "./cameraViewer";
import { CellPager } from "./cellPager";
import { cellCenter } from "./cells";

// Wires the three parts of the camera page together: the socket to node-bot,
// the engine drawing into the stage's canvases, and the pager that feeds the
// engine remembered cells around the view. React state only carries what the
// controls and the overview need; the 10-a-second view stream goes straight
// from the socket to the engine and never re-renders the page.

export interface CameraUi {
  link: CameraLink;
  session: SessionState | null;
  index: CameraIndex | null;
  info: CameraInfo | null;
  hud: CameraHud | null;
  /** Game coordinates of the view, from the engine (moves noticeably). */
  viewPos: Vec3 | null;
  /** Compass heading of the live camera in degrees, null in free cam. */
  heading: number | null;
  /** The engine could not start (no WebGL, or it threw). */
  engineError: string | null;
  /** Last refused request (`error` frame), e.g. a forget that failed. */
  refused: string | null;
  health: EngineHealth;
}

export interface CameraActions {
  connect(cameraId: string): void;
  disconnect(): void;
  scan(): void;
  setFreeCam(on: boolean): void;
  flyTo(x: number, z: number): void;
  setSpeed(mps: number): void;
  forget(ids: number[]): void;
}

const HEADING_STEP_DEG = 5;

export const useCamera = (
  botId: string,
  token: TOKEN,
  canvasRef: RefObject<HTMLCanvasElement | null>,
  labelsRef: RefObject<HTMLCanvasElement | null>,
  initialSpeed: number,
): [CameraUi, CameraActions] => {
  const [ui, setUi] = useState<CameraUi>({
    link: "connecting",
    session: null,
    index: null,
    info: null,
    hud: null,
    viewPos: null,
    heading: null,
    engineError: null,
    refused: null,
    health: { software: false, mapLoad: null, pace: null },
  });
  const socketRef = useRef<CameraSocket | null>(null);
  const viewerRef = useRef<CameraViewer | null>(null);
  const patch = (p: Partial<CameraUi>) => setUi((u) => ({ ...u, ...p }));

  useEffect(() => {
    const canvas = canvasRef.current;
    const labelsCanvas = labelsRef.current;
    if (!canvas || !labelsCanvas || !token) return;

    let viewer: CameraViewer;
    let socket: CameraSocket | null = null;
    let free = false;
    let heading: number | null = null;
    let pagerRef: CellPager | null = null;
    try {
      viewer = createCameraViewer({
        canvas,
        labelsCanvas,
        sendInput: (b, x, y) => socket?.send({ t: "input", b, x, y }),
        onHud: (hud) => {
          // The live camera's heading means nothing for a view flown by hand.
          free = hud.mode === "free";
          if (free) heading = null;
          patch(free ? { hud, heading: null } : { hud });
        },
        onHealth: (health) => patch({ health }),
        onMoved: (pos) => {
          // Optional chaining: the engine may report a first position while
          // createViewer is still running, before the pager exists.
          pagerRef?.setPosition(pos[0], pos[2]);
          patch({ viewPos: pos });
        },
      });
    } catch (err) {
      console.error("camera engine failed to start:", err);
      patch({ engineError: String((err as Error)?.message ?? err) });
      return;
    }
    viewer.setSpeed(initialSpeed);
    viewerRef.current = viewer;

    const pager = new CellPager(viewer, (ids) => socket?.send({ t: "cells", ids }) ?? false);
    pagerRef = pager;
    let levelUrl: string | null = null;
    let index: CameraIndex | null = null;
    let live = false;
    let placed = false; // free camera put somewhere sensible once, for a stored-only visit

    const setWorld = (w: CameraIndex["world"]) => {
      if (!w || w.levelUrl === levelUrl) return;
      levelUrl = w.levelUrl;
      viewer.setWorld(w);
    };

    // A visit with no live camera starts in free cam above the last place a
    // camera was used, or else the area seen most recently.
    const placeOnce = () => {
      if (placed || live || !index?.world) return;
      const cams = [...(index.cameras ?? [])].sort((a, b) => b.lastUsed - a.lastUsed);
      let spot: { x: number; z: number } | null = cams[0] ? { x: cams[0].pos[0], z: cams[0].pos[2] } : null;
      if (!spot) {
        const newest = Object.entries(index.cells ?? {}).sort((a, b) => b[1].seenAt - a[1].seenAt)[0];
        if (newest) spot = cellCenter(Number(newest[0]), index.world.size);
      }
      if (!spot) return;
      placed = true;
      viewer.setFreeCam(true);
      viewer.flyTo(spot.x, spot.z);
      pager.setPosition(spot.x, spot.z);
    };

    socket = new CameraSocket({
      botId,
      token,
      onLink: (link) => {
        if (link !== "open") pager.resetPending();
        patch({ link });
      },
      onMessage: (msg) => {
        switch (msg.t) {
          case "index": {
            index = { wipe: msg.wipe, world: msg.world, cells: msg.cells ?? {}, cameras: msg.cameras ?? [] };
            setWorld(index.world);
            pager.setIndex(index);
            patch({ index });
            placeOnce();
            break;
          }
          case "changed": {
            if (!index) break;
            // null = a cell the size cap dropped; an empty camera list = no camera changed.
            const cells = { ...index.cells };
            for (const [id, cell] of Object.entries(msg.cells ?? {})) {
              if (cell) cells[id] = cell;
              else delete cells[id];
            }
            index = { ...index, cells, cameras: msg.cameras && msg.cameras.length ? msg.cameras : index.cameras };
            pager.addKnown(Object.keys(msg.cells ?? {}).filter((id) => cells[id]).map(Number));
            patch({ index });
            break;
          }
          case "state": {
            const { t: _t, ...state } = msg;
            live = state.status === "subscribed" || state.status === "simulated";
            if (!live) pagerRef?.clearLive();
            viewer.setStatus(state);
            patch({ session: state });
            break;
          }
          case "world": {
            // A live session read the map. On a bot's very first use the index had
            // no world yet, and without one the overview has nothing to draw on.
            const world = { levelUrl: msg.levelUrl, mapImageUrl: msg.mapImageUrl, size: msg.size, buildDate: msg.buildDate, branch: msg.branch };
            setWorld(world);
            index = { wipe: msg.wipe ?? index?.wipe, world, cells: index?.cells ?? {}, cameras: index?.cameras ?? [] };
            pager.setIndex(index);
            patch({ index });
            break;
          }
          case "info": {
            const { t: _t, ...info } = msg;
            viewer.applyInfo(info);
            patch({ info });
            break;
          }
          case "view": {
            pager.noteView(msg);
            viewer.applyView(msg);
            if (free) break;
            // rot[1] is the yaw: 0 faces north (+z), positive turns east.
            const deg = (((msg.rot?.[1] ?? 0) * 180) / Math.PI + 360) % 360;
            if (heading === null || Math.abs(deg - heading) > HEADING_STEP_DEG) {
              heading = deg;
              patch({ heading: deg });
            }
            break;
          }
          case "trees":
            pager.noteTreeMeta(msg.meta);
            viewer.applyTrees(msg);
            break;
          case "body":
            viewer.setBody(typeof msg.x === "number" ? msg : null);
            break;
          case "cells":
            pager.receive(msg.cells ?? []);
            break;
          case "error":
            patch({ refused: msg.message || msg.code });
            break;
          default:
            break;
        }
      },
    });
    socketRef.current = socket;
    socket.start();

    const onResize = () => viewer.resize();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      socket?.close();
      socketRef.current = null;
      viewerRef.current = null;
      viewer.dispose();
    };
    // initialSpeed is read once at start; later changes go through setSpeed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId, token, canvasRef, labelsRef]);

  const connect = useCallback((cameraId: string) => {
    patch({ refused: null });
    // Going live means looking through the camera: leave the free cam, or the
    // picture stays wherever it was flown and the camera's keys do nothing.
    viewerRef.current?.setFreeCam(false);
    socketRef.current?.send({ t: "connect", cameraId, rays: false });
  }, []);
  const disconnect = useCallback(() => socketRef.current?.send({ t: "disconnect" }), []);
  const scan = useCallback(() => socketRef.current?.send({ t: "scan" }), []);
  const setFreeCam = useCallback((on: boolean) => {
    viewerRef.current?.setFreeCam(on);
    if (on) patch({ heading: null });
  }, []);
  const flyTo = useCallback((x: number, z: number) => {
    viewerRef.current?.setFreeCam(true);
    viewerRef.current?.flyTo(x, z);
    patch({ heading: null });
  }, []);
  const setSpeed = useCallback((mps: number) => viewerRef.current?.setSpeed(mps), []);
  const forget = useCallback((ids: number[]) => {
    // The server takes at most 64 cell ids in one message.
    for (let i = 0; i < ids.length; i += 64) socketRef.current?.send({ t: "forget", ids: ids.slice(i, i + 64) });
  }, []);

  return [ui, { connect, disconnect, scan, setFreeCam, flyTo, setSpeed, forget }];
};
