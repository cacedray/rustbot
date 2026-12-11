import React, { useState } from "react";
import type { KnownCamera } from "../../camera/cameraTypes";

// The toolbar under the picture. Stateless about the session itself: it is
// told what is possible and reports what was pressed.

export const SPEED_MIN = 5;
export const SPEED_MAX = 400;
// The slider is logarithmic: 5 to 20 m/s needs as much travel as 100 to 400,
// because that is where walking-pace inspection happens.
const SLIDER_STEPS = 1000;
const toSpeed = (s: number) => Math.round(SPEED_MIN * (SPEED_MAX / SPEED_MIN) ** (s / SLIDER_STEPS));
const toSlider = (mps: number) =>
  Math.round((Math.log(mps / SPEED_MIN) / Math.log(SPEED_MAX / SPEED_MIN)) * SLIDER_STEPS);

interface CameraControlsProps {
  cameraId: string;
  onCameraId: (id: string) => void;
  recentIds: string[];
  knownCameras: KnownCamera[];
  canConnect: boolean;
  live: boolean; // a session is subscribed or connecting
  canScan: boolean;
  scanTitle: string;
  freeCam: boolean;
  speed: number;
  canForget: boolean;
  forgetRadius: number;
  onConnect: () => void;
  onDisconnect: () => void;
  onScan: () => void;
  onFreeCam: (on: boolean) => void;
  onSpeed: (mps: number) => void;
  onForget: () => void;
}

const kindLabel = (k: KnownCamera["kind"]) => (k === "drone" ? "drone" : k === "turn" ? "turning camera" : "camera");

const CameraControls: React.FC<CameraControlsProps> = (p) => {
  const [sliderPos, setSliderPos] = useState(() => toSlider(p.speed));
  const options = new Map<string, string>();
  for (const id of p.recentIds) options.set(id, "used here before");
  for (const c of p.knownCameras) options.set(c.id, kindLabel(c.kind));

  return (
    <div className="cam-controls">
      <form
        className="cam-connect"
        onSubmit={(e) => {
          e.preventDefault();
          if (p.canConnect && p.cameraId.trim()) p.onConnect();
        }}
      >
        <input
          className="field cam-id"
          value={p.cameraId}
          onChange={(e) => p.onCameraId(e.target.value)}
          placeholder="Camera or drone ID"
          aria-label="Camera or drone ID"
          list="cam-known-ids"
          spellCheck={false}
          autoComplete="off"
        />
        <datalist id="cam-known-ids">
          {[...options].map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </datalist>
        <button
          type="submit"
          className={`btn${p.live ? "" : " accent"}`}
          disabled={!p.canConnect || !p.cameraId.trim()}
        >
          Connect
        </button>
        <button type="button" className="btn" disabled={!p.live} onClick={p.onDisconnect}>
          Disconnect
        </button>
      </form>

      <div className="cam-tools">
        <button type="button" className="ghost-btn" disabled={!p.canScan} onClick={p.onScan} title={p.scanTitle}>
          Scan around
        </button>
        <button
          type="button"
          className={`ghost-btn${p.freeCam ? " active" : ""}`}
          aria-pressed={p.freeCam}
          onClick={() => p.onFreeCam(!p.freeCam)}
          title="Fly around what was seen yourself, with W A S D and the mouse"
        >
          Free cam
        </button>
        <label className="cam-speed" title="How fast the free cam flies">
          <span>Speed</span>
          <input
            type="range"
            min={0}
            max={SLIDER_STEPS}
            value={sliderPos}
            onChange={(e) => {
              const s = Number(e.target.value);
              setSliderPos(s);
              p.onSpeed(toSpeed(s));
            }}
          />
          <span className="cam-speed-val">{p.speed} m/s</span>
        </label>
        <button
          type="button"
          className="ghost-btn danger"
          disabled={!p.canForget}
          onClick={p.onForget}
          title={`Delete what is stored within ${p.forgetRadius} m of the view. The rest of the map stays.`}
        >
          Forget within {p.forgetRadius} m
        </button>
      </div>
    </div>
  );
};

export default CameraControls;
