import { useEffect, useMemo, useState } from "react";
import { Navigate, useNavigate, useParams } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import { useBots } from "../context/BotsContext";
import {
  DashboardPush,
  initWebSocket,
  subscribeDashboard,
  unsubscribeDashboard,
} from "../backendConnection/websocket";
import {
  MapMeta,
  activeEventCount,
  fetchMapImage,
  getMapMeta,
} from "../services/dashboardService";
import LiveMap, { MapMarkerItem, MarkerLayerSpec } from "../components/dashboard/LiveMap";
import TeamRoster from "../components/dashboard/TeamRoster";
import EventStatus from "../components/dashboard/EventStatus";
import { isHiddenMonument, monumentName } from "../utils/monumentNames";
import { positionLabel } from "../utils/mapMath";

// Per-server live dashboard ("live map") — built to sit on a second monitor
// all day. Snapshots arrive as pushes over the existing /ws socket (the page
// subscribes by botId; the backend polls the node-bot only while somebody
// watches). Map meta + JPEG are fetched once and re-fetched when the snapshot's
// mapVersion says the map changed (wipe).

const MAP_RETRY_MS = 5000;
const STALE_AFTER_MS = 10000;

interface LayerPrefs {
  monuments: boolean;
  vendys: boolean;
  grid: boolean;
}

const loadLayerPrefs = (): LayerPrefs => {
  try {
    const parsed = JSON.parse(localStorage.getItem("dash.layers") ?? "");
    return {
      monuments: parsed.monuments !== false,
      vendys: parsed.vendys === true,
      grid: parsed.grid !== false,
    };
  } catch {
    return { monuments: true, vendys: false, grid: true };
  }
};

const ServerDashboard = () => {
  const { botId } = useParams<{ botId: string }>();
  const { token, user } = useAuth();
  const { bots, setBots } = useBots();
  const navigate = useNavigate();

  const [push, setPush] = useState<DashboardPush | null>(null);
  const [lastPushAt, setLastPushAt] = useState<number | null>(null);
  const [meta, setMeta] = useState<MapMeta | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [layerPrefs, setLayerPrefs] = useState<LayerPrefs>(loadLayerPrefs);
  const [, forceTick] = useState(0);

  // Subscribe for pushes. initWebSocket is idempotent and covers deep links /
  // second-monitor tabs where the Dashboard page never mounted.
  useEffect(() => {
    if (!botId || !token) return;
    initWebSocket(setBots, token);
    subscribeDashboard(botId, (msg) => {
      if (msg.error === "forbidden") {
        navigate("/dashboard", { replace: true });
        return;
      }
      setPush(msg);
      setLastPushAt(Date.now());
    });
    return () => unsubscribeDashboard(botId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId, token]);

  // Durations re-render with every 2s push; this slow tick only exists so the
  // "reconnecting…" staleness banner can appear when pushes STOP.
  useEffect(() => {
    const t = setInterval(() => forceTick((n) => n + 1), 5000);
    return () => clearInterval(t);
  }, []);

  const snapshot = push?.snapshot ?? null;

  // Wipe mid-view: the pushes now describe a different map than the one we
  // rendered — drop meta+image and let the retry loop below refetch.
  const pushedMapVersion = snapshot?.mapVersion ?? null;
  useEffect(() => {
    if (meta && pushedMapVersion && meta.mapVersion !== pushedMapVersion) {
      setMeta(null);
      setImageUrl(null);
    }
  }, [meta, pushedMapVersion]);

  // Fetch map meta + image; retry while either is missing (bot just started,
  // just wiped, or node-bot briefly down).
  useEffect(() => {
    if (!botId || !token || (meta && imageUrl)) return;
    let live = true;
    const load = async () => {
      if (live && !meta) {
        const m = await getMapMeta(botId, token);
        if (live && m) setMeta(m);
      }
      if (live && !imageUrl) {
        const url = await fetchMapImage(botId, token);
        if (!url) return;
        if (live) setImageUrl(url);
        else URL.revokeObjectURL(url);
      }
    };
    load();
    const t = setInterval(load, MAP_RETRY_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [botId, token, meta, imageUrl]);

  // Blob URLs are manual memory: revoke each one when it's replaced/unmounted.
  useEffect(() => {
    return () => {
      if (imageUrl) URL.revokeObjectURL(imageUrl);
    };
  }, [imageUrl]);

  useEffect(() => {
    localStorage.setItem("dash.layers", JSON.stringify(layerPrefs));
  }, [layerPrefs]);

  const layers = useMemo<MarkerLayerSpec[]>(() => {
    const list: MarkerLayerSpec[] = [];
    // DOM order = paint order: monuments lowest, teammates on top.
    if (meta) {
      list.push({
        id: "monuments",
        visible: layerPrefs.monuments,
        items: meta.monuments
          .filter((m) => !isHiddenMonument(m.token))
          .map((m, i) => ({
            id: `${m.token}:${i}`,
            world: { x: m.x, y: m.y },
            kind: "monument",
            label: monumentName(m.token),
          })),
      });
    }
    if (snapshot) {
      const mapSize = snapshot.server?.mapSize ?? null;
      const at = (p: { x: number; y: number }) =>
        mapSize ? ` (${positionLabel(p.x, p.y, mapSize)})` : "";
      list.push({
        id: "vendys",
        visible: layerPrefs.vendys,
        items: snapshot.vendys.map((v) => ({
          id: String(v.id),
          world: { x: v.x, y: v.y },
          kind: "vendy",
          title: `${v.name ?? "Vending machine"}${v.outOfStock ? " (out of stock)" : ""}`,
        })),
      });
      const events: MapMarkerItem[] = [];
      if (snapshot.events?.heli.active) {
        events.push({
          id: "heli",
          world: snapshot.events.heli.active,
          kind: "event-heli",
          label: "Heli",
          title: `Patrol Helicopter${at(snapshot.events.heli.active)}`,
        });
      }
      if (snapshot.events?.cargo.active) {
        events.push({
          id: "cargo",
          world: snapshot.events.cargo.active,
          kind: "event-cargo",
          label: "Cargo",
          title: `Cargo Ship${at(snapshot.events.cargo.active)}`,
        });
      }
      list.push({ id: "events", visible: true, items: events });
      if (snapshot.team) {
        list.push({
          id: "team",
          visible: true,
          // Offline members are not drawn — their last position is stale;
          // the roster covers them.
          items: snapshot.team.members
            .filter((m) => m.isOnline)
            .map((m) => ({
              id: m.steamId,
              world: { x: m.x, y: m.y },
              kind: "teammate",
              label: m.name,
              dead: !m.isAlive,
              title: `${m.name}${at({ x: m.x, y: m.y })}${m.isAlive ? "" : " — dead"}`,
            })),
        });
      }
    }
    return list;
  }, [meta, snapshot, layerPrefs]);

  if (!botId) return <Navigate to="/dashboard" replace />;

  const bot = bots.find((b) => b.botId === botId);
  const serverName = snapshot?.server?.name || bot?.serverName || "Server";
  const now = snapshot?.now ?? Date.now();
  const mapSize = snapshot?.server?.mapSize ?? meta?.mapSize ?? null;
  const stale = lastPushAt !== null && Date.now() - lastPushAt > STALE_AFTER_MS;

  const banner = !push
    ? "connecting…"
    : stale
      ? "reconnecting…"
      : push.error === "node-unreachable"
        ? "bot service unreachable"
        : push.error === "bot-offline"
          ? "bot is not running — start it from the dashboard"
          : null;

  const team = snapshot?.team ?? null;
  const teamMeta = team
    ? `${team.members.filter((m) => m.isOnline).length}/${team.members.length}`
    : "—";
  const activeEvents = activeEventCount(snapshot?.events ?? null);
  const mapMetaLabel = `${mapSize ?? "—"} · ${
    push?.error ? "offline" : stale || !push ? "…" : "live"
  }`;

  const chip = (key: keyof LayerPrefs, label: string) => (
    <button
      type="button"
      className="live-chip"
      aria-pressed={layerPrefs[key]}
      onClick={() => setLayerPrefs((p) => ({ ...p, [key]: !p[key] }))}
    >
      {label}
    </button>
  );

  return (
    <div className="content">
      <header className="topbar">
        <div className="topbar-left">
          <div className="logo-tile">R</div>
          <span className="wordmark">Rustbot</span>
          <span className="live-title">{serverName}</span>
          {snapshot?.server && (
            <span className="live-pop">
              {snapshot.server.players}/{snapshot.server.maxPlayers} online
            </span>
          )}
        </div>
        <div className="user-controll">
          <span className="topbar-user">{user}</span>
          <button className="ghost-btn" onClick={() => navigate("/dashboard")}>
            Back to dashboard
          </button>
        </div>
      </header>

      <main className="live-wrap">
        <div className="live-grid-main">
          <section className="lpanel map">
            <div className="lpanel-head">
              <span className="lpanel-title">Map</span>
              <span className="lpanel-meta">{mapMetaLabel}</span>
            </div>
            <div className="lpanel-body flush">
              <div className="live-map-canvas">
                <LiveMap
                  imageUrl={imageUrl}
                  meta={meta}
                  layers={layers}
                  showGrid={layerPrefs.grid}
                  dimmed={push?.error === "bot-offline"}
                />
                {banner && <div className="live-banner">{banner}</div>}
                <div className="live-layer-toggles">
                  {chip("grid", "Grid")}
                  {chip("monuments", "Monuments")}
                  {chip("vendys", "Shops")}
                </div>
              </div>
            </div>
          </section>

          <section className="lpanel">
            <div className="lpanel-head">
              <span className="lpanel-title">Events</span>
              <span className="lpanel-meta">{activeEvents || "—"}</span>
            </div>
            <div className="lpanel-body">
              <EventStatus events={snapshot?.events ?? null} mapSize={mapSize} now={now} />
            </div>
          </section>

          <section className="lpanel">
            <div className="lpanel-head">
              <span className="lpanel-title">Team</span>
              <span className="lpanel-meta">{teamMeta}</span>
            </div>
            <div className="lpanel-body">
              <TeamRoster team={team} mapSize={mapSize} now={now} />
            </div>
          </section>
        </div>
      </main>
    </div>
  );
};

export default ServerDashboard;
