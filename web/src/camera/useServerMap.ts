import { useEffect, useState } from "react";
import type { TOKEN } from "../types";
import { MapMeta, fetchMapImage, getMapMeta } from "../services/dashboardService";

// The dashboard's map picture, for the camera page's overview. Same endpoints
// and the same transform (utils/mapMath), but a different retry rule: the
// dashboard retries every 5s because its pushes tell it when the bot can
// answer, and this page has no pushes. So it only asks while the bot list says
// the bot is running, and backs off, because a running bot whose game server
// is silent would otherwise cost a WARN line in two services every 5s for as
// long as the tab is open (the 2026-07-30 lesson in ServerDashboard.tsx).

const BACKOFF_MS = [3000, 6000, 12000, 30000, 60000];

// A bot that is not running has no dashboard map to borrow. The game also
// publishes the same picture as a file (AppInfo.mapImageUrl, which a live camera
// session reads and the store remembers), so the overview uses that instead.
// Only from Facepunch's file server: the URL comes out of stored data.
const PUBLIC_MAP_HOST = "https://files.facepunch.com/";

export const useServerMap = (botId: string, token: TOKEN, running: boolean, world?: { mapImageUrl?: string | null; size: number } | null) => {
  const [meta, setMeta] = useState<MapMeta | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const done = !!meta && !!imageUrl;
  const publicUrl = world?.mapImageUrl && world.mapImageUrl.startsWith(PUBLIC_MAP_HOST) ? world.mapImageUrl : null;
  const worldSize = world?.size ?? 0;

  useEffect(() => {
    if (running || done || !publicUrl || !worldSize) return;
    let live = true;
    (async () => {
      try {
        const blob = await (await fetch(publicUrl)).blob();
        const bitmap = await createImageBitmap(blob);
        const { width, height } = bitmap;
        bitmap.close();
        if (!live) return;
        // The picture is the world at 2 m per pixel plus an ocean border on every side.
        setMeta({ mapVersion: "public", mapSize: worldSize, imageWidth: width, imageHeight: height, oceanMargin: Math.max(0, (width - worldSize / 2) / 2), background: null, monuments: [] });
        setImageUrl(URL.createObjectURL(blob));
      } catch {
        // no picture: the overview draws its squares on a blank ground
      }
    })();
    return () => {
      live = false;
    };
  }, [running, done, publicUrl, worldSize]);

  useEffect(() => {
    if (!running || !token || done) return;
    let live = true;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Local copies: the state setters re-render, but this loop must not restart
    // (and fetch the image twice) just because the meta landed.
    let m: MapMeta | null = null;
    const load = async () => {
      if (!m) {
        m = await getMapMeta(botId, token);
        if (!live) return;
        if (m) setMeta(m);
      }
      // The image URL is cached immutable, so it must carry the map version:
      // only ask once the meta has said which map this is.
      if (m) {
        const url = await fetchMapImage(botId, token, m.mapVersion);
        if (url && !live) URL.revokeObjectURL(url);
        if (!live) return;
        if (url) {
          setImageUrl(url);
          return;
        }
      }
      timer = setTimeout(load, BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)]);
    };
    void load();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [botId, token, running, done]);

  useEffect(() => {
    return () => {
      if (imageUrl) URL.revokeObjectURL(imageUrl);
    };
  }, [imageUrl]);

  return { meta, imageUrl };
};
