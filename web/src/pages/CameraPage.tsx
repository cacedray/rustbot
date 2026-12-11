import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Navigate, useNavigate, useParams } from "react-router-dom";
import AppHeader from "../components/AppHeader";
import AppFooter from "../components/AppFooter";
import ConfirmDialog from "../components/ConfirmDialog";
import CameraStage, { CameraHudBar } from "../components/camera/CameraStage";
import CameraControls, { SPEED_MAX, SPEED_MIN } from "../components/camera/CameraControls";
import CameraOverview from "../components/camera/CameraOverview";
import { useAuth } from "../context/AuthContext";
import { useBots } from "../context/BotsContext";
import { initWebSocket } from "../backendConnection/websocket";
import { useCamera } from "../camera/useCamera";
import { useServerMap } from "../camera/useServerMap";
import { stageStatus } from "../camera/cameraCopy";
import { cellsWithin } from "../camera/cells";
import "../camera/camera.css";

// /servers/:botId/camera (docs/camera.md section 5). Lazy-loaded from
// routes.tsx so three.js and the engine stay out of the main bundle. Anyone
// who can open the bot's dashboard has full control here (owner decision
// 2026-12-11); the backend's ticket endpoint is what enforces that.

// Forget always means "everything stored within this far of the view", never
// the whole map: one camera's surroundings can be thrown away and scanned
// again while the rest stays (owner, 2026-12-11).
const FORGET_RADIUS_M = 400;
const RECENT_IDS_MAX = 8;
const DEFAULT_SPEED = 40;

const recentKey = (botId: string) => `camera.ids.${botId}`;

const loadRecent = (botId: string): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(recentKey(botId)) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, RECENT_IDS_MAX) : [];
  } catch {
    return [];
  }
};

const loadSpeed = (): number => {
  const v = Number(localStorage.getItem("camera.speed"));
  return Number.isFinite(v) && v >= SPEED_MIN && v <= SPEED_MAX ? v : DEFAULT_SPEED;
};

const CameraPage = () => {
  const { botId = "" } = useParams<{ botId: string }>();
  const { token } = useAuth();
  const { bots, applyBotList } = useBots();
  const navigate = useNavigate();

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const labelsRef = useRef<HTMLCanvasElement | null>(null);
  const [speed, setSpeedState] = useState(loadSpeed);
  const [recentIds, setRecentIds] = useState(() => loadRecent(botId));
  const [cameraId, setCameraId] = useState(() => recentIds[0] ?? "");
  const [confirmForget, setConfirmForget] = useState(false);

  const [ui, act] = useCamera(botId, token, canvasRef, labelsRef, speed);

  // The bot list (name, running) arrives over /ws; a deep link to this page
  // never mounted the Dashboard that usually opens it. Idempotent.
  useEffect(() => {
    if (token) initWebSocket(applyBotList, token);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);
  const bot = bots.find((b) => b.botId === botId);
  const { meta, imageUrl } = useServerMap(botId, token, !!bot?.running, ui.index?.world);

  const session = ui.session;
  const status = session?.status ?? "idle";
  const live =
    ui.link === "open" && (status === "subscribed" || status === "simulated" || status === "connecting");
  const cellCount = Object.keys(ui.index?.cells ?? {}).length;
  const stage = stageStatus(ui.link, session, cellCount > 0, ui.engineError, ui.hud?.mode === "free");
  const empty =
    ui.link === "open" && !!ui.index && !ui.index.world && status !== "subscribed" && status !== "simulated";

  const currentKind = ui.index?.cameras?.find((c) => c.id === session?.cameraId)?.kind ?? null;
  const isDrone = currentKind === "drone" || ui.hud?.mode === "drone";
  const canScan = status === "subscribed" && !session?.scan && !isDrone && currentKind !== "fixed";

  const forgetIds = useMemo(() => {
    const size = ui.index?.world?.size;
    if (!size || !ui.viewPos) return [];
    const ids = Object.keys(ui.index?.cells ?? {}).map(Number);
    return cellsWithin(ids, ui.viewPos[0], ui.viewPos[2], FORGET_RADIUS_M, size);
  }, [ui.index, ui.viewPos]);

  const connect = () => {
    const id = cameraId.trim();
    if (!id) return;
    const next = [id, ...recentIds.filter((x) => x !== id)].slice(0, RECENT_IDS_MAX);
    setRecentIds(next);
    localStorage.setItem(recentKey(botId), JSON.stringify(next));
    act.connect(id);
  };

  const setSpeed = (mps: number) => {
    setSpeedState(mps);
    localStorage.setItem("camera.speed", String(mps));
    act.setSpeed(mps);
  };

  const { flyTo } = act;
  const onFly = useCallback((x: number, z: number) => flyTo(x, z), [flyTo]);
  const onPickCamera = useCallback((id: string) => setCameraId(id), []);

  if (!botId) return <Navigate to="/dashboard" replace />;

  const serverName = bot?.serverName || "Server";
  const mapLoad = ui.health.mapLoad;
  const stageMeta = mapLoad
    ? `loading the map${mapLoad.total ? ` ${Math.round((mapLoad.loaded / mapLoad.total) * 100)}%` : ""}`
    : session?.cameraId
    ? `${session.cameraId}${isDrone ? " · drone" : ""}${ui.info && ui.info.version < 2 ? " · no 3D data" : ""}`
    : "no camera";

  return (
    <div className="content">
      <AppHeader
        identName={serverName}
        identSub={<span className="hdr-sub-text">camera</span>}
        actions={
          <button className="ghost-btn" type="button" onClick={() => navigate(`/servers/${botId}`)}>
            Back to the server
          </button>
        }
      />
      <main className="page-main wide cam-main">
        <div className="cam-row">
          <section className="panel cam-stage-panel">
            <div className="panel-head">
              <span className="panel-title">Camera</span>
              <span className="panel-meta">{stageMeta}</span>
            </div>
            {ui.health.software && (
              <p className="cam-warn">
                <strong>Hardware acceleration is off in this browser.</strong> The 3D view is being
                drawn without the graphics card, so it will be slow and choppy. In Chrome or Edge:
                open Settings, then System, switch on "Use graphics acceleration when available" and
                restart the browser. In Firefox: Settings, General, Performance, "Use hardware
                acceleration when available".
              </p>
            )}
            <CameraStage
              canvasRef={canvasRef}
              labelsRef={labelsRef}
              status={stage}
              hud={ui.hud}
              viewers={session?.viewers ?? []}
              empty={empty}
            />
            <CameraHudBar hud={ui.hud} pace={ui.health.pace} />
            <CameraControls
              cameraId={cameraId}
              onCameraId={setCameraId}
              recentIds={recentIds}
              knownCameras={ui.index?.cameras ?? []}
              canConnect={ui.link === "open" && !ui.engineError}
              live={live}
              canScan={canScan}
              scanTitle={
                isDrone
                  ? "A drone cannot scan"
                  : "Turn the camera once all the way round so everything near it is stored, then put it back"
              }
              freeCam={ui.hud?.mode === "free"}
              speed={speed}
              canForget={ui.link === "open" && forgetIds.length > 0}
              forgetRadius={FORGET_RADIUS_M}
              onConnect={connect}
              onDisconnect={act.disconnect}
              onScan={act.scan}
              onFreeCam={act.setFreeCam}
              onSpeed={setSpeed}
              onForget={() => setConfirmForget(true)}
            />
            {ui.refused && <p className="cam-note err">The bot refused that: {ui.refused}</p>}
          </section>

          <section className="panel cam-overview-panel">
            <div className="panel-head">
              <span className="panel-title">Overview</span>
              <span className="panel-meta">
                {cellCount} {cellCount === 1 ? "area" : "areas"} stored
              </span>
            </div>
            <div className="lv-map-canvas cam-overview">
              <CameraOverview
                meta={meta}
                imageUrl={imageUrl}
                index={ui.index}
                viewPos={ui.viewPos}
                heading={ui.heading}
                onFly={onFly}
                onPickCamera={onPickCamera}
              />
            </div>
            <p className="cam-overview-note">
              Shaded squares hold stored data: brighter means seen more recently. Click the map to fly
              there.
              {!imageUrl && " The map picture appears once the bot is running or a camera has been watched live."}
            </p>
          </section>
        </div>
      </main>
      {confirmForget && (
        <ConfirmDialog
          title={`Forget everything within ${FORGET_RADIUS_M} m?`}
          detail={`Everything stored within ${FORGET_RADIUS_M} m of where the view is now is deleted (${forgetIds.length} ${
            forgetIds.length === 1 ? "square" : "squares"
          }). The rest of the map stays. Looking at the area again stores it again.`}
          confirmLabel="Forget"
          onCancel={() => setConfirmForget(false)}
          onConfirm={() => {
            act.forget(forgetIds);
            setConfirmForget(false);
          }}
        />
      )}
      <AppFooter />
    </div>
  );
};

export default CameraPage;
