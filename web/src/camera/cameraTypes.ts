// The camera websocket protocol, typed from docs/camera.md 4.2 and the store
// index from 4.4. That file is the contract; a field here that disagrees with
// it is a bug in one of the two. Coordinates are the game's: x east, y up,
// z north, centred on 0 (NOT the dashboard's 0..mapSize map coordinates).

export type Vec3 = [number, number, number];

/** One `VisibleEntity` as the game sends it, flat. Stored copies come back
 *  without `id`; the page gives them synthetic ones before handing them on. */
export interface CameraEntity {
  id: number;
  prefab: number;
  p: Vec3;
  r: Vec3; // degrees
  scale?: number;
  flags?: number;
  grade?: number;
  skin?: number;
  ms?: number;
  variant?: number;
  name?: string;
  health?: number;
  pivots?: unknown;
  values?: unknown;
  lastEvent?: number;
  eventCount?: number;
  player?: true;
  pl?: Record<string, unknown>;
}

export type StoredEntity = Omit<CameraEntity, "id">;

export interface CameraWorld {
  levelUrl: string;
  /** The server map as a public picture on Facepunch's file server (the same one Rust+ getMap returns). */
  mapImageUrl?: string | null;
  size: number;
  buildDate?: number | string | null;
  branch?: string | null;
}

export type CameraKind = "turn" | "drone" | "fixed";

export interface KnownCamera {
  id: string;
  pos: Vec3;
  kind: CameraKind;
  lastUsed: number;
}

export interface CellSummary {
  n: number;
  seenAt: number;
}

export interface CameraIndex {
  wipe?: string | null;
  world: CameraWorld | null;
  cells?: Record<string, CellSummary>;
  cameras?: KnownCamera[];
  bytes?: number;
}

// "simulated" is the offline dev server's practice drone (never production);
// the engine treats it as live.
export type SessionStatus = "idle" | "connecting" | "subscribed" | "simulated" | "error";

export interface SessionState {
  status: SessionStatus;
  error?: string | null;
  cameraId?: string | null;
  controlFlags?: number;
  version?: number;
  viewers?: string[];
  scan?: { step: number; total: number } | null;
  log?: string[];
  /** Set for someone on the page who has not joined: the camera others are watching live. */
  watching?: { cameraId: string | null; viewers: string[] } | null;
}

export interface CameraInfo {
  width: number;
  height: number;
  nearPlane: number;
  farPlane: number;
  controlFlags: number;
  version: number;
}

export interface CameraView {
  fov: number;
  pos: Vec3;
  rot: Vec3; // radians
  time?: number;
  ents?: CameraEntity[];
  removed?: number[];
}

export interface TreeCell {
  index: number;
  version: number;
  prefabIds: number[];
  trees: string; // base64, 9 bytes per tree
}

export interface TreeMeta {
  cellSize: number;
  gridSize: number;
  radius: number;
}

export interface TreesMessage {
  meta: TreeMeta;
  cells: TreeCell[];
  dropped: number[];
}

export interface CharacterBody {
  x: number;
  y: number;
  z: number;
  alive: boolean;
  online: boolean;
}

export interface StoredCell {
  id: number;
  seenAt: number;
  ents: StoredEntity[];
  trees?: { version: number; prefabIds: number[]; trees: string };
}

export type ServerMessage =
  | { t: "hello"; botId: string; user: string; canControl: boolean }
  | ({ t: "index" } & CameraIndex)
  | ({ t: "state" } & SessionState)
  | ({ t: "info" } & CameraInfo)
  | ({ t: "world"; wipe?: string } & CameraWorld)
  | ({ t: "view" } & CameraView)
  | ({ t: "trees" } & TreesMessage)
  | { t: "rays"; n: number; o: number; d: string }
  | ({ t: "body" } & CharacterBody)
  | { t: "body"; x?: undefined }
  | { t: "cells"; cells: StoredCell[] }
  | { t: "changed"; cells?: Record<string, CellSummary>; cameras?: KnownCamera[] }
  | { t: "error"; code: string; message?: string }
  | { t: "pong" };

export type ClientMessage =
  | { t: "connect"; cameraId: string; rays?: boolean }
  | { t: "disconnect" }
  | { t: "input"; b: number; x: number; y: number }
  | { t: "scan" }
  | { t: "cells"; ids: number[] }
  | { t: "forget"; ids: number[] }
  | { t: "forget"; all: true }
  | { t: "ping" };

/** What the engine reports for the readout on the picture. */
export interface CameraHud {
  mode: "free" | "drone" | "turn" | null;
  stat: string;
  keysHtml: string;
  warn: boolean;
  speed: number;
  pointerLocked: boolean;
}
