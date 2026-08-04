import { useEffect, useMemo, useRef, useState } from "react";
import { Navigate, useNavigate, useParams } from "react-router-dom";
import AppHeader from "../components/AppHeader";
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
  RustmapsMonument,
  addGroup,
  fetchMapImage,
  fetchRustmapsMonuments,
  fetchRustmapsOverlay,
  getMapMeta,
} from "../services/dashboardService";
import LiveMap, { MapMarkerItem, MarkerLayerSpec } from "../components/dashboard/LiveMap";
import TeamRoster from "../components/dashboard/TeamRoster";
import EventStatus from "../components/dashboard/EventStatus";
import SmartSwitches from "../components/dashboard/SmartSwitches";
import TcUpkeep from "../components/dashboard/TcUpkeep";
import TrackedTeams from "../components/dashboard/TrackedTeams";
import CommandLog from "../components/dashboard/CommandLog";
import VendyPanel from "../components/dashboard/VendyPanel";
import GroupPanel from "../components/dashboard/GroupPanel";
import {
  isHiddenMonument,
  isUnderwaterLab,
  monumentName,
  UNDERWATER_LAB_NAME,
} from "../utils/monumentNames";
import { toNodeHeatmap } from "../utils/nodeHeatmap";
import {
  duskNote,
  fmtDuration,
  fmtGameClock,
  gameHourNow,
  positionLabel,
} from "../utils/mapMath";

// Per-server live view, built to the design handoff (scratchpad
// dashboard-design/design_handoff_rustbot_dashboard) — and the page the whole
// app's look now comes from: the shared top bar (server identity / pop / socket
// pill) and panel shell live in App.css, the lv-* classes here are only what
// this page alone has. EVENTS + TEAM + TRACKED TEAMS top row, MAP + tools rail,
// COMMAND LOG; snapshots ride the /ws dashboard envelope.

const MAP_RETRY_MS = 5000;
const STALE_AFTER_MS = 10000;
// Grace before "the game server told us nothing" is treated as a fault rather
// than a bot that has only just connected (getInfo retries for ~2 min).
const SERVER_SILENT_AFTER_MS = 45000;
// How long a heli crash site stays on the map after the kill. Long enough to
// walk there and clear it; the crates are gone well before it lapses.
const CRASH_SHOWN_MS = 10 * 60 * 1000;
// Matches MarkerFeed.HELI_CRATE_BURN_MS — the same fire the bot announces.
const HELI_BURN_MS = 5 * 60 * 1000;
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

// The one panel slot top-left over the map: sell orders for one clicked vendy
// (ids.length 1) or a whole clicked stack, or a clicked group's member editor.
type MapPanel = { kind: "vendy"; ids: number[] } | { kind: "group"; name: string } | null;

/**
 * Rust+ stopped sending vending-machine and event map markers (rust_reboot/main
 * #159958), measured empty against a live server on 2026-08-04. The panels and
 * layers that read them would render "waiting for the marker poll…" forever, so
 * they are hidden rather than shown empty.
 *
 * Everything behind this flag is LEFT INTACT: the layer builders still run, the
 * snapshot still carries the fields, and the components are still imported.
 * Flipping this to false brings the Events panel, the Shops and Events chips and
 * both map layers back exactly as they were. The in-game half of the same shelf
 * is node-bot/rustplus/shelvedCommands.js; the two move together.
 *
 * Typed `boolean` on purpose: as a `true` literal, TypeScript narrows the other
 * branch away and stops type-checking the code we intend to restore.
 */
const MARKERS_SHELVED: boolean = true;

interface LayerPrefs {
  grid: boolean;
  monuments: boolean;
  vendys: boolean;
  events: boolean;
  nodes: boolean; // RustMaps ore-node spawn heatmap overlay
  // RustMaps map features. Separate toggles because they answer different
  // questions: a well is somewhere you go, a god rock is somewhere you build.
  wells: boolean;
  rocks: boolean;
}

const loadLayerPrefs = (): LayerPrefs => {
  try {
    const parsed = JSON.parse(localStorage.getItem("dash.layers") ?? "");
    return {
      grid: parsed.grid !== false,
      monuments: parsed.monuments !== false,
      vendys: parsed.vendys === true,
      events: parsed.events !== false,
      nodes: parsed.nodes === true,
      // Off by default: ~31 extra marks on a 4500 map, which is more than the
      // named monuments and busies the map for anyone not looking for them.
      wells: parsed.wells === true,
      rocks: parsed.rocks === true,
    };
  } catch {
    return {
      grid: true,
      monuments: true,
      vendys: false,
      events: true,
      nodes: false,
      wells: false,
      rocks: false,
    };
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
  const [overlayUrl, setOverlayUrl] = useState<string | null>(null);
  const [features, setFeatures] = useState<RustmapsMonument[] | null>(null);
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

  // Is it worth asking for the map at all right now?
  //
  // The two retry loops below are unconditional 5s timers keyed only on "do I
  // have the thing yet". Nothing in them ever asked whether an answer was
  // POSSIBLE, so a stopped bot left the page requesting mapMeta + mapImage +
  // rustmapsLayer every 5 seconds for as long as the tab stayed open — forever,
  // since a stopped bot never starts itself. Each attempt also wrote a WARN in
  // BOTH the backend and node-bot (the reason is `blocking`), so one idle
  // browser tab produced a steady ~24 warn lines a minute across two services.
  // Observed 2026-07-30 right after stopping a bot.
  //
  // These three states cannot resolve without something else changing, and that
  // something (a start, a re-pair, the node coming back) arrives as a NEW push,
  // which re-runs these effects on its own. So stopping is safe: nothing is
  // waiting on the timer to notice.
  const mapFetchable =
    !!push &&
    push.error !== "bot-offline" &&
    push.error !== "node-unreachable" &&
    !pairing;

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

  // RustMaps node-spawn heatmap overlay: fetched only while the Nodes layer is
  // on and we have a resolved map; retried on the same clock as the base image
  // (the node needs a BattleMetrics match first, which can lag the map itself).
  useEffect(() => {
    // Gated on the map VERSION, not on full mapMeta. The overlay only needs the
    // version for its cache key, and mapMeta additionally waits on the feed's
    // map geometry — waiting for that serialised the overlay behind a fetch it
    // does not depend on, adding a retry period before it could even start.
    const version = pushedMapVersion ?? meta?.mapVersion ?? null;
    if (!botId || !token || !mapFetchable || !layerPrefs.nodes || !version || overlayUrl) {
      return;
    }
    let live = true;
    const load = async () => {
      const raw = await fetchRustmapsOverlay(botId, "nodes", token, version);
      if (!raw) return;
      // Rebuild the raw stencil as a density heat map (once — see nodeHeatmap).
      // If that fails for any reason the raw layer is still correct, just noisier.
      const heat = await toNodeHeatmap(raw);
      if (heat) URL.revokeObjectURL(raw);
      const url = heat ?? raw;
      if (live) setOverlayUrl(url);
      else URL.revokeObjectURL(url);
    };
    load();
    const t = setInterval(load, MAP_RETRY_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [botId, token, mapFetchable, layerPrefs.nodes, meta, pushedMapVersion, overlayUrl]);

  // Water wells + god rocks. One fetch per map, cached node-side by map id, so
  // this is a single request per page load rather than anything periodic — but
  // it shares the same retry clock because the node needs a BattleMetrics match
  // to resolve the map first, which can lag the map itself.
  //
  // Fetched once EITHER toggle is on, since both kinds ride one response;
  // filtering to what is actually shown happens at render time.
  useEffect(() => {
    const version = pushedMapVersion ?? meta?.mapVersion ?? null;
    const wanted = layerPrefs.wells || layerPrefs.rocks;
    if (!botId || !token || !mapFetchable || !wanted || !version || features) return;
    let live = true;
    const load = async () => {
      const list = await fetchRustmapsMonuments(botId, token, version);
      if (list && live) setFeatures(list);
    };
    load();
    const t = setInterval(load, MAP_RETRY_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [
    botId,
    token,
    mapFetchable,
    layerPrefs.wells,
    layerPrefs.rocks,
    meta,
    pushedMapVersion,
    features,
  ]);

  // Drop the overlay and the map features on wipe (new map) so both re-fetch
  // against the new mapid.
  useEffect(() => {
    setOverlayUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setFeatures(null);
  }, [pushedMapVersion]);

  // Revoke the overlay blob when it's replaced / on unmount.
  useEffect(() => {
    return () => {
      if (overlayUrl) URL.revokeObjectURL(overlayUrl);
    };
  }, [overlayUrl]);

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
    // Above the named monuments, below everything live. Two layers rather than
    // one so each toggle works independently off the single shared fetch.
    if (features) {
      for (const [id, kind, visible] of [
        ["wells", "well", layerPrefs.wells],
        ["rocks", "rock", layerPrefs.rocks],
      ] as const) {
        list.push({
          id,
          visible,
          items: features
            .filter((f) => (kind === "well" ? f.kind === "waterwell" : f.kind === "godrock"))
            .map((f, i) => ({
              id: `${kind}:${i}`,
              world: { x: f.x, y: f.y },
              kind,
              // "Large God Rock" -> "LARGE". The layer toggle already says God
              // rocks, so repeating the noun on 25 markers is what actually
              // crowds the map; the size is the only part that varies and the
              // only part worth reading. Wells keep their full name: there are
              // six, and "Water Well" IS the name.
              label: f.kind === "godrock" ? f.label.replace(/\s*god rock$/i, "") : f.label,
            })),
        });
      }
    }
    if (snapshot) {
      const mapSize = snapshot.server?.mapSize ?? null;
      const at = (p: { x: number; y: number }) =>
        mapSize ? ` (${positionLabel(p.x, p.y, mapSize)})` : "";
      list.push({
        id: "vendys",
        visible: layerPrefs.vendys && !MARKERS_SHELVED,
        cluster: true,
        items: snapshot.vendys.map((v) => ({
          id: String(v.id),
          world: { x: v.x, y: v.y },
          kind: "vendy",
          title: `${v.name ?? "Vending machine"}${v.outOfStock ? " (out of stock)" : ""}`,
          onClick: () => setMapPanel({ kind: "vendy", ids: [v.id] }),
        })),
      });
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
      const events: MapMarkerItem[] = [];
      if (snapshot.events?.heli.active) {
        events.push({
          id: "heli",
          world: snapshot.events.heli.active,
          kind: "event-heli",
          label: "HELI",
          title: `Patrol Helicopter${at(snapshot.events.heli.active)}`,
        });
      }
      // Crash site of a downed heli: Rust removes the marker the moment it
      // dies, so the wreck is only findable if we hold the spot ourselves.
      // Ages out CRASH_SHOWN_MS after the kill — by then the crates are long
      // looted or despawned.
      // snapshot.now, not the `now` further down: this memo runs above that
      // declaration, and every push carries its own clock anyway.
      const crash = snapshot.events?.heli.crash ?? null;
      if (crash && snapshot.now - crash.at < CRASH_SHOWN_MS) {
        const since = snapshot.now - crash.at;
        events.push({
          id: "crash",
          world: { x: crash.x, y: crash.y },
          kind: "event-crash",
          label: "CRASH",
          title:
            `Heli went down${at(crash)} · ${fmtDuration(since)} ago, ` +
            (since < HELI_BURN_MS
              ? `crates still burning (${fmtDuration(HELI_BURN_MS - since)} left)`
              : "crates lootable"),
        });
      }
      if (snapshot.events?.cargo.active) {
        events.push({
          id: "cargo",
          world: snapshot.events.cargo.active,
          kind: "event-cargo",
          label: "CARGO",
          title: `Cargo Ship${at(snapshot.events.cargo.active)}`,
        });
      }
      list.push({
        id: "events",
        visible: layerPrefs.events && !MARKERS_SHELVED,
        items: events,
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
  const serverSilent =
    !!push &&
    !push.error &&
    !stale &&
    !pairing &&
    !snapshot?.server &&
    firstPushAt.current !== null &&
    Date.now() - firstPushAt.current > SERVER_SILENT_AFTER_MS;

  const banner = !push
    ? "connecting…"
    : stale
      ? "reconnecting…"
      : push.error === "node-unreachable"
        ? "bot service unreachable"
        : push.error === "bot-offline"
          ? "bot is not running, hit Start bot on the left"
          : pairing
            ? `${pairing.detail} Pair this server again in the Rust+ mobile app and the bot picks it up on its own. Until then it stays idle, so there is no map, team or events.`
            : serverSilent
              ? "the game server is not answering this bot, so there is no map yet. It may be rate limiting us after a restart; this usually clears on its own."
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
        <div className={`lv-row-top${MARKERS_SHELVED ? " no-events" : ""}`}>
          {!MARKERS_SHELVED && (
            <section className="panel">
              <div className="panel-head">
                <span className="panel-title">Events</span>
              </div>
              <EventStatus events={snapshot?.events ?? null} mapSize={mapSize} now={now} />
            </section>
          )}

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
                overlayUrl={layerPrefs.nodes ? overlayUrl : null}
                dimmed={push?.error === "bot-offline"}
                placing={placing}
                onMapClick={placing ? placeGroup : undefined}
                onClusterClick={(items) =>
                  setMapPanel({ kind: "vendy", ids: items.map((i) => Number(i.id)) })
                }
              />
              {mapPanel?.kind === "vendy" && (
                <VendyPanel
                  botId={botId}
                  token={token}
                  shops={mapPanel.ids.map((id) => {
                    const v = snapshot?.vendys.find((x) => x.id === id);
                    return { id, gridLabel: v && mapSize ? positionLabel(v.x, v.y, mapSize) : null };
                  })}
                  onClose={() => setMapPanel(null)}
                />
              )}
              {mapPanel?.kind === "group" && (
                <GroupPanel
                  botId={botId}
                  token={token}
                  group={snapshot?.groups?.find((g) => g.name === mapPanel.name) ?? null}
                  onClose={() => setMapPanel(null)}
                />
              )}
              {banner && <div className="live-banner">{banner}</div>}
              <div className="live-layer-toggles">
                {chip("grid", "Grid")}
                {chip("monuments", "Monuments")}
                {!MARKERS_SHELVED && chip("vendys", "Shops")}
                {!MARKERS_SHELVED && chip("events", "Events")}
                {chip("nodes", "Nodes", layerPrefs.nodes && !overlayUrl)}
                {chip("wells", "Wells", layerPrefs.wells && !features)}
                {chip("rocks", "God rocks", layerPrefs.rocks && !features)}
                <button
                  type="button"
                  className="live-chip"
                  aria-pressed={placing}
                  disabled={actionsDisabled}
                  onClick={() => setPlacing((p) => !p)}
                >
                  ＋ Group
                </button>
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
