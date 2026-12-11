import React from "react";
import type { CameraHud } from "../../camera/cameraTypes";
import type { StageStatus } from "../../camera/cameraCopy";

// The 3D picture: the engine's two canvases (scene + text labels) and the
// few readouts laid over them (status pill, viewers, messages). Everything here is display; the engine owns the
// canvases' pixels and the pointer lock, the page owns what the overlays say.

interface CameraStageProps {
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
  labelsRef: React.RefObject<HTMLCanvasElement | null>;
  status: StageStatus;
  hud: CameraHud | null;
  viewers: string[];
  /** Nothing was ever seen and nothing is live: explain the page instead. */
  empty: boolean;
}

const CameraStage: React.FC<CameraStageProps> = ({ canvasRef, labelsRef, status, hud, viewers, empty }) => (
  <div className="cam-stage">
    <canvas ref={canvasRef} className="cam-gl" />
    <canvas ref={labelsRef} className="cam-labels" />
    <div className={`cam-pill ${status.tone}`}>
      <span className="status-pill-dot" />
      {status.pill}
    </div>
    {viewers.length > 1 && (
      <div className="cam-viewers" title="Everyone with this page open">
        Watching: {viewers.join(", ")}
      </div>
    )}
    {empty && status.tone !== "err" ? (
      <div className="cam-empty">
        <p>
          This page draws in 3D what a camera or drone on this server sees, and keeps every area it
          has looked at so you can fly through it later.
        </p>
        <p>
          It needs Rust+ Premium on the bot owner's account, and the owner's character logged out of
          the server. Enter a camera or drone ID from the game below and press Connect.
        </p>
      </div>
    ) : (
      status.hint && <div className={`cam-hint${status.tone === "err" ? " err" : ""}`}>{status.hint}</div>
    )}
    {hud?.mode && hud.mode !== "free" && hud.pointerLocked && <div className="cam-aim" />}
  </div>
);

// What is being flown, its numbers and its keys. A bar UNDER the picture: the
// picture itself stays free of instructions (owner, 2026-12-11). It keeps its
// height while nothing is flown, so the controls below do not jump.
interface Pace {
  fps: number;
  slowest: number;
  loading: number;
}

export const CameraHudBar: React.FC<{ hud: CameraHud | null; pace?: Pace | null }> = ({ hud, pace }) => (
  <div className={`cam-hud${hud?.mode && hud.warn ? " warn" : ""}`}>
    {hud?.mode ? (
      <>
        <span className="cam-hud-stat">{hud.stat}</span>
        {/* keysHtml is the engine's own markup (<kbd> key caps built from
            constant strings in engine code), never anything from the wire. */}
        <span className="cam-hud-keys" dangerouslySetInnerHTML={{ __html: hud.keysHtml }} />
      </>
    ) : (
      <span className="cam-hud-keys">Connect a camera or switch on Free cam to move the view.</span>
    )}
    {/* How the page itself is running, so "it lags" comes with numbers: a low
        frame rate, one long frame (a stutter), or models still arriving. */}
    {pace && (
      <span
        className="cam-pace"
        title="Frames a second, the longest single frame in the last second, and models still being fetched"
      >
        {pace.fps} fps · slowest frame {pace.slowest} ms
        {pace.loading > 0 ? ` · loading ${pace.loading} ${pace.loading === 1 ? "model" : "models"}` : ""}
      </span>
    )}
  </div>
);

export default CameraStage;
