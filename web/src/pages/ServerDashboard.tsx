import { useEffect, useMemo, useRef, useState } from "react";
import { Navigate, useNavigate, useParams } from "react-router-dom";
import AppHeader from "../components/AppHeader";
import CameraMark from "../components/CameraMark";
import AppFooter from "../components/AppFooter";
import { useAuth } from "../context/AuthContext";
import { useBots } from "../context/BotsContext";
import {
  DashboardPush,
  initWebSocket,
  subscribeDashboard,
  unsubscribeDashboard,
} from "../backendConnection/websocket";
import {
  DashboardChatRow,
  MapMeta,
  addGroup,
  fetchMapImage,
  fetchRustmapsUrl,
  getMapMeta,
} from "../services/dashboardService";
import LiveMap, { MarkerLayerSpec } from "../components/dashboard/LiveMap";
import TeamRoster from "../components/dashboard/TeamRoster";
import SmartSwitches from "../components/dashboard/SmartSwitches";
import TcUpkeep from "../components/dashboard/TcUpkeep";
import TrackedTeams from "../components/dashboard/TrackedTeams";
import CommandLog from "../components/dashboard/CommandLog";
import GroupPanel from "../components/dashboard/GroupPanel";
import LinkRustPlusButton from "../components/LinkRustPlusButton";
import { connBlocksMap, connView } from "../utils/rustplusStatus";
import {
  isHiddenMonument,
  isUnderwaterLab,
  monumentName,
  UNDERWATER_LAB_NAME,
} from "../utils/monumentNames";
import {
  duskNote,
  fmtGameClock,
  gameHourNow,
  positionLabel,
} from "../utils/mapMath";

// Per-server live view, built to the design handoff (scratchpad
// dashboard-design/design_handoff_rustbot_dashboard) — and the page the whole
// app's look now comes from: the shared top bar (server identity / pop / socket
// pill) and panel shell live in App.css, the lv-* classes here are only what
// this page alone has. TEAM + TRACKED TEAMS top row, MAP + tools rail, COMMAND
// LOG; snapshots ride the /ws dashboard envelope.

const MAP_RETRY_MS = 5000;
const STALE_AFTER_MS = 10000;
// Grace before "the game server told us nothing" is treated as a fault rather
// than a bot that has only just connected (getInfo retries for ~2 min).
const SERVER_SILENT_AFTER_MS = 45000;
// Ceiling on how far a player can actually travel, in world units per second.
// Nothing in Rust outruns a helicopter (~40); 60 leaves room for a late push
// without ever mistaking a respawn — which lands hundreds of metres away at
// least — for movement.
const MAX_TRAVEL_PER_SEC = 60;

// One teammate's last drawn position, for telling travel from a respawn.
interface TeamSample {
  x: number;
  y: number;
  spawnTime: number | null;
  at: number;
}

// The one panel slot top-left over the map: a clicked group's member editor.
type MapPanel = { kind: "group"; name: string } | null;

interface LayerPrefs {
  grid: boolean;
  monuments: boolean;
}

const loadLayerPrefs = (): LayerPrefs => {
  try {
    const parsed = JSON.parse(localStorage.getItem("dash.layers") ?? "");
    return {
      grid: parsed.grid !== false,
      monuments: parsed.monuments !== false,
    };
  } catch {
    return { grid: true, monuments: true };
  }
};

// "wipe day 4 · map 4500" — from snapshot fields only.
//
// The seed used to be the third part, read off mapVersion's first segment.
// Rust+ stopped sending it (rust_reboot/main #160075, measured absent on the
// wire 2026-08-04), so that segment is now always "0" and printing it would be
// worse than printing nothing. mapVersion itself stays: it is still the map
// image's cache key, it just has one fewer component that means anything.
const identSub = (
  wipeTime: number | null | undefined,
  mapSize: number | null | undefined,
  now: number,
) => {
  const parts: string[] = [];
  if (wipeTime) parts.push(`wipe day ${Math.floor((now - wipeTime) / 86_400_000) + 1}`);
  if (mapSize) parts.push(`map ${mapSize}`);
  return parts.join(" · ");
};

const ServerDashboard = () => {
  const { botId } = useParams<{ botId: string }>();
  const { token } = useAuth();
  const { bots, applyBotList, toggleBot } = useBots();
  const navigate = useNavigate();

  const [push, setPush] = useState<DashboardPush | null>(null);
  const [chatRows, setChatRows] = useState<DashboardChatRow[] | null>(null);
  const [lastPushAt, setLastPushAt] = useState<number | null>(null);
  const [meta, setMeta] = useState<MapMeta | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  // The rustmaps.com page for this map. We no longer draw RustMaps data
  // ourselves (see gm/rustmapsOverlay.js), so the map links out to them instead.
  const [rustmapsUrl, setRustmapsUrl] = useState<string | null>(null);
  const [layerPrefs, setLayerPrefs] = useState<LayerPrefs>(loadLayerPrefs);
  const [mapPanel, setMapPanel] = useState<MapPanel>(null);
  const [placing, setPlacing] = useState(false);
  const [powerBusy, setPowerBusy] = useState(false);
  // When pushes STARTED arriving. A bot that just connected legitimately has no
  // server info for a moment; only after this grace period is "still nothing"
  // worth reporting as a fault.
  const firstPushAt = useRef<number | null>(null);
  const prevTeamRef = useRef<Map<string, TeamSample>>(new Map());
  const [, forceTick] = useState(0);

  // Subscribe for pushes. initWebSocket is idempotent and covers deep links /
  // second-monitor tabs where the Dashboard page never mounted.
  useEffect(() => {
    if (!botId || !token) return;
    initWebSocket(applyBotList, token);
    subscribeDashboard(botId, (msg) => {
      if (msg.error === "forbidden") {
        navigate("/dashboard", { replace: true });
        return;
      }
      setPush(msg);
      // chat may be absent on a backend Mongo blip — keep the last good rows.
      if (msg.chat) setChatRows(msg.chat);
      if (firstPushAt.current === null) firstPushAt.current = Date.now();
      setLastPushAt(Date.now());
    });
    return () => unsubscribeDashboard(botId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId, token]);

  // Durations re-render with every 2s push; this slow tick only exists so the
  // socket pill can flip when pushes STOP.
  useEffect(() => {
    const t = setInterval(() => forceTick((n) => n + 1), 5000);
    return () => clearInterval(t);
  }, []);

  const snapshot = push?.snapshot ?? null;

  // The game server refuses this bot's Rust+ pairing (see the banner below).
  const pairing = snapshot?.pairing ?? null;
  // The bot's Rust+ connection state (docs/rustplus-relay.md section 5). When a
  // node-bot sends it, it is the banner's source of truth and `pairing` is
  // only the fallback for one that does not.
  const connection = snapshot?.connection ?? null;
  const connState = connection?.state ?? null;

  // Is it worth asking for the map at all right now?
  //
  // The two retry loops below are unconditional 5s timers keyed only on "do I
  // have the thing yet". Nothing in them ever asked whether an answer was
  // POSSIBLE, so a stopped bot left the page requesting mapMeta + mapImage
  // every 5 seconds for as long as the tab stayed open — forever,
  // since a stopped bot never starts itself. Each attempt also wrote a WARN in
  // BOTH the backend and node-bot (the reason is `blocking`), so one idle
  // browser tab produced a steady ~24 warn lines a minute across two services.
  // Observed 2026-07-30 right after stopping a bot.
  //
  // These three states cannot resolve without something else changing, and that
  // something (a start, a re-pair, the node coming back) arrives as a NEW push,
  // which re-runs these effects on its own. So stopping is safe: nothing is
  // waiting on the timer to notice.
  //
  // The latched connection states (link expired, pair again, account busy,
  // relay paused) are the same kind of wait and stop the loop too; the
  // transient ones (connecting, down, server offline) keep retrying as before.
  const mapFetchable =
    !!push &&
    push.error !== "bot-offline" &&
    push.error !== "node-unreachable" &&
    !pairing &&
    !connBlocksMap(connState);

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
    if (!botId || !token || !mapFetchable || (meta && imageUrl)) return;
    let live = true;
    // In PARALLEL, not one after the other. These hit different node-bot state
    // (mapMeta is a memory read, mapImage can wait on a real getMap), and
    // awaiting them in sequence meant a slow or failed image pushed the meta
    // request into the NEXT 5s retry — the map sat blank for the sum of both
    // instead of the slower of the two.
    const load = async () => {
      await Promise.all([
        (async () => {
          if (!live || meta) return;
          const m = await getMapMeta(botId, token);
          if (live && m) setMeta(m);
        })(),
        (async () => {
          if (!live || imageUrl) return;
          const url = await fetchMapImage(botId, token, pushedMapVersion);
          if (!url) return;
          if (live) setImageUrl(url);
          else URL.revokeObjectURL(url);
        })(),
      ]);
    };
    load();
    const t = setInterval(load, MAP_RETRY_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [botId, token, mapFetchable, meta, imageUrl, pushedMapVersion]);

  // Blob URLs are manual memory: revoke each one when it's replaced/unmounted.
  useEffect(() => {
    return () => {
      if (imageUrl) URL.revokeObjectURL(imageUrl);
    };
  }, [imageUrl]);

  // The rustmaps.com link for this map. One request, cached node-side per wipe,
  // and it costs nothing at rustmaps.com: the map id is read out of the
  // BattleMetrics payload we already fetch. Shares the base image's retry clock
  // because that BM match can lag the map itself. A 404 is normal (BM may not
  // list this server) and simply leaves the button hidden.
  useEffect(() => {
    const version = pushedMapVersion ?? meta?.mapVersion ?? null;
    if (!botId || !token || !mapFetchable || !version || rustmapsUrl) return;
    let live = true;
    const load = async () => {
      const url = await fetchRustmapsUrl(botId, token, version);
      if (url && live) setRustmapsUrl(url);
    };
    load();
    const t = setInterval(load, MAP_RETRY_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [botId, token, mapFetchable, meta, pushedMapVersion, rustmapsUrl]);

  // Drop the link on wipe (new map, new rustmaps id) so it re-resolves.
  useEffect(() => {
    setRustmapsUrl(null);
  }, [pushedMapVersion]);

  useEffect(() => {
    localStorage.setItem("dash.layers", JSON.stringify(layerPrefs));
  }, [layerPrefs]);

  // Last drawn position per teammate, sampled AFTER render so the layer memo
  // above always compares against the previous push (see `jump`).
  useEffect(() => {
    if (!snapshot?.team) return;
    const next = new Map<string, TeamSample>();
    for (const m of snapshot.team.members) {
      if (m.isOnline) {
        next.set(m.steamId, { x: m.x, y: m.y, spawnTime: m.spawnTime, at: snapshot.now });
      }
    }
    prevTeamRef.current = next;
  }, [snapshot]);

  const layers = useMemo<MarkerLayerSpec[]>(() => {
    const list: MarkerLayerSpec[] = [];
    // DOM order = paint order: monuments lowest, teammates on top.
    if (meta) {
      list.push({
        id: "monuments",
        visible: layerPrefs.monuments,
        items: meta.monuments
          .filter((m) => !isHiddenMonument(m.token))
          .map((m, i) =>
            isUnderwaterLab(m.token)
              ? {
                  id: `${m.token}:${i}`,
                  world: { x: m.x, y: m.y },
                  kind: "lab" as const,
                  label: UNDERWATER_LAB_NAME,
                }
              : {
                  id: `${m.token}:${i}`,
                  world: { x: m.x, y: m.y },
                  kind: "monument" as const,
                  label: monumentName(m.token),
                },
          ),
      });
    }
    if (snapshot) {
      const mapSize = snapshot.server?.mapSize ?? null;
      const at = (p: { x: number; y: number }) =>
        mapSize ? ` (${positionLabel(p.x, p.y, mapSize)})` : "";
      // Map groups: always drawn (user-created, few) — the label IS the grid
      // name, the tooltip carries the member summary.
      list.push({
        id: "groups",
        visible: true,
        items: (snapshot.groups ?? []).map((g) => ({
          id: g.name,
          world: { x: g.x, y: g.y },
          kind: "group",
          label: g.name,
          title: g.members.length
            ? `${g.members.filter((m) => m.online).length}/${g.members.length} online`
            : "empty group",
          onClick: () => setMapPanel({ kind: "group", name: g.name }),
        })),
      });
      if (snapshot.team) {
        const prev = prevTeamRef.current;
        list.push({
          id: "team",
          visible: true,
          // Offline members are not drawn — their last position is stale;
          // the roster covers them.
          items: snapshot.team.members
            .filter((m) => m.isOnline)
            .map((m) => {
              // Teammates glide between pushes like the events do, EXCEPT when
              // the move wasn't travel — a respawn would otherwise sail the
              // marker across the map at a constant crawl, drawing a path the
              // player never took (and implying a position they were never at).
              // spawnTime changing IS the respawn; the distance check is the
              // backstop for anything else that relocates a player.
              const before = prev.get(m.steamId);
              const elapsedSec = before
                ? Math.max(1, (snapshot.now - before.at) / 1000)
                : 0;
              const jump =
                !before ||
                before.spawnTime !== m.spawnTime ||
                Math.hypot(m.x - before.x, m.y - before.y) > MAX_TRAVEL_PER_SEC * elapsedSec;
              return {
                id: m.steamId,
                world: { x: m.x, y: m.y },
                kind: "teammate" as const,
                label: m.name,
                dead: !m.isAlive,
                jump,
                title: `${m.name}${at({ x: m.x, y: m.y })}${m.isAlive ? "" : ", dead"}`,
              };
            }),
        });
      }
    }
    return list;
  }, [meta, snapshot, layerPrefs]);

  if (!botId) return <Navigate to="/dashboard" replace />;

  const bot = bots.find((b) => b.botId === botId);
  const serverName = snapshot?.server?.name || bot?.serverName || "Server";
  // The bot list is the fastest truth (flips with the power switch); the push
  // error covers a deep link that lands before the list arrives.
  const botOff = bot ? !bot.running : push?.error === "bot-offline";

  // Power lives here too, so a stopped server can be brought up without a trip
  // back to the list. Same call the list's switch makes: toggleBot flips the
  // shared list optimistically and the next ws push confirms it. Disabled
  // until the list arrives — we'd be guessing at the current state otherwise.
  const togglePower = async () => {
    if (!bot) return;
    setPowerBusy(true);
    await toggleBot(bot, token);
    setPowerBusy(false);
  };
  const now = snapshot?.now ?? Date.now();
  const mapSize = snapshot?.server?.mapSize ?? meta?.mapSize ?? null;
  const stale = lastPushAt !== null && Date.now() - lastPushAt > STALE_AFTER_MS;

  // `pairing` is derived above, with the map-fetch gate that depends on it. It
  // outranks serverSilent below: both look identical from here (no server info
  // ever arrives), but only this one has a cause and a cure worth naming.
  //
  // The bot is up and pushing, but the GAME server has answered nothing — no
  // getInfo, so no map size, so no map and no overlays. Distinct from the case
  // above: here the server is silent rather than refusing, which is usually
  // rate limiting or a restart stampede and usually clears on its own.
  // With a connection state on hand, "silent" only means something while that
  // state claims a live connection; every other state is already its own,
  // better-worded banner.
  const serverSilent =
    !!push &&
    !push.error &&
    !stale &&
    !pairing &&
    (!connection || connState === "connected") &&
    !snapshot?.server &&
    firstPushAt.current !== null &&
    Date.now() - firstPushAt.current > SERVER_SILENT_AFTER_MS;

  // tone: "need" = the user has to act (accent, may carry a button); "quiet" =
  // transient, no alarm; "plain" = the banner as it always looked.
  type Banner = { text: string; tone: "plain" | "need" | "quiet"; relink?: boolean };
  const silentBanner: Banner = {
    text: "the game server is not answering this bot, so there is no map yet. It may be rate limiting us after a restart; this usually clears on its own.",
    tone: "plain",
  };
  const conn = connView(connState);
  const banner: Banner | null = !push
    ? { text: "connecting…", tone: "plain" }
    : stale
      ? { text: "reconnecting…", tone: "plain" }
      : push.error === "node-unreachable"
        ? { text: "bot service unreachable", tone: "plain" }
        : push.error === "bot-offline"
          ? { text: "bot is not running, hit Start bot on the left", tone: "plain" }
          : connection
            ? // `detail` is operator English and is never shown here; the copy
              // comes from the state alone. An unknown state says nothing.
              conn && conn.tone !== "ok"
              ? {
                  text: conn.text,
                  tone: conn.tone === "need" ? "need" : conn.tone === "quiet" ? "quiet" : "plain",
                  relink: conn.action === "relink",
                }
              : serverSilent
                ? silentBanner
                : null
            : pairing
              ? {
                  text: `${pairing.detail} Pair this server again in the Rust+ mobile app and the bot picks it up on its own. Until then it stays idle, so there is no map, team or events.`,
                  tone: "plain",
                }
              : serverSilent
                ? silentBanner
                : null;

  const team = snapshot?.team ?? null;
  const teamMeta = team
    ? `${team.members.filter((m) => m.isOnline).length}/${team.members.length} online`
    : "—";
  const trackedGroups = snapshot?.groups ?? [];
  const trackedPlayers = snapshot?.trackedPlayers ?? [];
  // "10 devices · 2 groups" (handoff). Em dash until the first device scan.
  const switchCount = snapshot?.switches?.length ?? null;
  const groupCount = snapshot?.deviceGroups?.length ?? 0;
  const switchMeta =
    switchCount === null
      ? "—"
      : `${switchCount} ${switchCount === 1 ? "device" : "devices"}` +
        (groupCount ? ` · ${groupCount} ${groupCount === 1 ? "group" : "groups"}` : "");
  const players = snapshot?.server?.players ?? null;
  const maxPlayers = snapshot?.server?.maxPlayers ?? null;
  const queued = snapshot?.server?.queuedPlayers ?? 0;
  const popPct =
    players !== null && maxPlayers ? Math.min(100, Math.round((players / maxPlayers) * 100)) : 0;

  // MAP header meta: in-game clock + dusk/dawn once the time cache filled;
  // status text until then / while degraded.
  const liveState = push?.error ? "offline" : stale || !push ? "…" : "live";
  const gameTime = snapshot?.time ?? null;
  const mapHeadMeta =
    gameTime && liveState === "live"
      ? `${fmtGameClock(gameHourNow(gameTime, now))} · ${duskNote(gameTime, gameHourNow(gameTime, now), now)}`
      : `${mapSize ?? "—"} · ${liveState}`;

  const actionsDisabled = !push || !!push.error || stale;

  // `busy` marks a layer that is on but whose data is still coming. The node
  // heat map needs a BattleMetrics lookup, a CDN download and an image pass, so
  // without this the map just sits there and reads as "the toggle did nothing".
  const chip = (key: keyof LayerPrefs, label: string, busy = false) => (
    <button
      type="button"
      className="live-chip"
      aria-pressed={layerPrefs[key]}
      aria-busy={busy || undefined}
      onClick={() => setLayerPrefs((p) => ({ ...p, [key]: !p[key] }))}
    >
      {label}
      {busy && <span className="live-chip-busy">loading</span>}
    </button>
  );

  // Placement mode: a clean single click (LiveMap's slop logic filters drags)
  // places the group; the node validates bounds and names it by grid cell. An
  // out-of-bounds/failed placement keeps the mode armed — the chip cancels.
  const placeGroup = async (world: { x: number; y: number }) => {
    const name = await addGroup(botId, world.x, world.y, token);
    if (name) {
      setPlacing(false);
      setMapPanel({ kind: "group", name });
    }
  };

  return (
    <div className="content">
      <AppHeader
        identName={serverName}
        // Pop meter first, then the wipe/map line — one mono subline
        // under the server name. A stopped bot says SO, right here: it is not
        // "waiting for server info", it is waiting to be turned on. The
        // status caption stays the shared SERVICE pill (AppHeader default) —
        // socket/bot degradation shows in the map banner and the MAP meta.
        identSub={
          <>
            {players !== null && maxPlayers !== null && (
              <span className="hdr-pop">
                <span>
                  <span className="hdr-pop-now">{players}</span>/{maxPlayers}
                </span>
                <span className="hdr-pop-bar">
                  <span className="hdr-pop-fill" style={{ width: `${popPct}%` }} />
                </span>
                {queued > 0 && <span className="hdr-pop-queue">+{queued} queue</span>}
              </span>
            )}
            <span className="hdr-sub-text">
              {(players !== null && maxPlayers !== null ? "· " : "") +
                (botOff
                  ? "bot is off, hit Start bot to bring it up"
                  : identSub(snapshot?.server?.wipeTime, mapSize, now) ||
                    "waiting for server info…")}
            </span>
          </>
        }
        // The 3D camera view (docs/camera.md), beside the server name. It
        // works with the bot stopped too: the stored areas need no live
        // connection.
        identAction={
          <button
            className="hdr-cam"
            type="button"
            onClick={() => navigate(`/servers/${botId}/camera`)}
            title="See in 3D what a camera or drone on this server sees"
          >
            <CameraMark />
            <span className="hdr-cam-word">Camera</span>
            <span className="hdr-cam-tag">3D</span>
          </button>
        }
        actions={
          <button
            className={`ghost-btn${bot?.running ? " danger" : ""}`}
            disabled={!bot || powerBusy}
            onClick={togglePower}
            title={
              bot
                ? bot.running
                  ? "Stop this bot"
                  : "Start this bot"
                : "waiting for the server list…"
            }
          >
            {powerBusy ? "…" : bot?.running ? "Stop bot" : "Start bot"}
          </button>
        }
      />

      <main className="page-main wide">
        <div className="lv-row-top no-events">
          <section className="panel">
            <div className="panel-head">
              <span className="panel-title">Team</span>
              <span className="panel-meta">{teamMeta}</span>
            </div>
            <TeamRoster team={team} mapSize={mapSize} now={now} />
          </section>

          {/* TrackedTeams owns its whole panel (head + ALL/ONLINE filter) —
              the design handoff puts the filter in the head, so the shell
              stays out here and the head lives in the component. Group
              member editing is on the map (marker click opens GroupPanel). */}
          <section className="panel">
            <TrackedTeams
              botId={botId}
              token={token}
              groups={trackedGroups}
              players={trackedPlayers}
              now={now}
            />
          </section>
        </div>

        <div className="lv-row-main">
          <section className="panel">
            <div className="panel-head">
              <span className="panel-title">Map</span>
              <span className="panel-meta">{mapHeadMeta}</span>
            </div>
            <div className="lv-map-canvas">
              <LiveMap
                imageUrl={imageUrl}
                meta={meta}
                layers={layers}
                showGrid={layerPrefs.grid}
                dimmed={push?.error === "bot-offline"}
                placing={placing}
                onMapClick={placing ? placeGroup : undefined}
              />
              {mapPanel?.kind === "group" && (
                <GroupPanel
                  botId={botId}
                  token={token}
                  group={snapshot?.groups?.find((g) => g.name === mapPanel.name) ?? null}
                  onClose={() => setMapPanel(null)}
                />
              )}
              {banner && (
                <div
                  className={`live-banner${banner.tone !== "plain" ? ` ${banner.tone}` : ""}`}
                  role={banner.tone === "need" ? "status" : undefined}
                >
                  <span className="live-banner-text">{banner.text}</span>
                  {/* Same flow as User Settings; the node redials on its own
                      once the new token lands, and the next push clears this. */}
                  {banner.relink && <LinkRustPlusButton className="primary-btn accent" />}
                </div>
              )}
              <div className="live-layer-toggles">
                {chip("grid", "Grid")}
                {chip("monuments", "Monuments")}
                <button
                  type="button"
                  className="live-chip"
                  aria-pressed={placing}
                  disabled={actionsDisabled}
                  onClick={() => setPlacing((p) => !p)}
                >
                  ＋ Group
                </button>
                {/* We stopped drawing RustMaps data (ore nodes, water wells, god
                    rocks) and link to them instead. Hidden rather than disabled
                    when the id will not resolve: a dead button asks a question
                    nobody can answer. rel=noreferrer as well as noopener, so an
                    outbound click carries no dashboard URL with it. */}
                {rustmapsUrl && (
                  <a
                    className="live-chip live-chip-link"
                    href={rustmapsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    title="Open this map on rustmaps.com: ore nodes, loot, monuments"
                  >
                    RustMaps
                  </a>
                )}
              </div>
            </div>
          </section>

          <div className="lv-rail">
            <section className="panel">
              <div className="panel-head">
                <span className="panel-title">Smart Switches</span>
                <span className="panel-meta">{switchMeta}</span>
              </div>
              <SmartSwitches
                switches={snapshot?.switches ?? null}
                groups={snapshot?.deviceGroups ?? null}
                botId={botId}
                token={token}
                disabled={actionsDisabled}
              />
            </section>
            <section className="panel">
              <div className="panel-head">
                <span className="panel-title">TC Upkeep</span>
              </div>
              <TcUpkeep tcs={snapshot?.tcs ?? null} now={now} />
            </section>
          </div>
        </div>

        <section className="panel">
          <div className="panel-head">
            <span className="panel-title">Command Log</span>
            <span className="panel-meta">team chat · in-game</span>
          </div>
          <CommandLog rows={chatRows} botId={botId} token={token} disabled={actionsDisabled} />
        </section>
      </main>
      <AppFooter />
    </div>
  );
};

export default ServerDashboard;
