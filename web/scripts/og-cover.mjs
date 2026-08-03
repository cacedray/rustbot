// Regenerate public/og-cover.jpg, the 1200x630 card Discord/Twitter/Slack show
// when someone pastes https://rustbot.ccdray.com/ into a channel.
//
//   node scripts/og-cover.mjs
//
// WHY THIS IS A SCRIPT AND NOT A ONE-OFF EXPORT. The first cover was drawn by
// hand and then quietly outlived the page it advertised: the landing page was
// rewritten twice while the unfurl kept showing the retired "Stop checking your
// phone" headline for months. Nobody noticed, because the one place it renders
// is somebody else's Discord channel. Now the card is built from the same
// tokens, the same map render and the same words as the page, and rebuilding it
// is one command.
//
// It is NOT part of `npm run build`. It needs a browser, it changes a checked-in
// binary, and the card only moves when the pitch does. Run it by hand and commit
// the jpg.
//
// Needs playwright, same as check-routes.mjs, and skips with a message when it
// is missing so nothing in CI or the Docker build depends on a browser download.
//
// AFTER REGENERATING, BUMP THE ?v= ON og:image IN index.html. Discord proxies
// the image through media.discordapp.net and caches it by source URL, and
// Cloudflare edge-caches the jpg; without a new query string both keep serving
// the old card long after the deploy. Same reasoning as the favicon busters in
// ICONS.md, and the same failure mode: it looks like the change never shipped.

import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pub = resolve(here, "../public");

let chromium;
try {
  ({ chromium } = await import("playwright"));
} catch {
  console.log("og-cover: playwright not installed, skipping");
  process.exit(0);
}

// Inlined as a data URI rather than served: setContent gives the page an
// about:blank origin, so a relative src resolves against nothing and the map
// silently renders as a blank box.
const mapDataUri = `data:image/jpeg;base64,${(await readFile(resolve(pub, "hero-map.jpg"))).toString("base64")}`;

// Markers, as percentages of the square map render. The heli, the cargo ship and
// the team are placed the way the landing hero places them (see
// landing/heroSnapshot.ts): a patrol heli over the forest, cargo out in the
// eastern water, and an invented team on empty ground, because the position of a
// real player is exactly what this product does not publish.
const MARKERS = [
  { kind: "team", x: 25.5, y: 44.5, label: "jonte" },
  { kind: "team", x: 28.5, y: 47.5 },
  { kind: "team", x: 23.5, y: 49.0, label: "kez" },
  { kind: "heli", x: 46.0, y: 26.0, label: "heli" },
  // Kept off the right edge on purpose: the scene bleeds past x=1200 and a
  // label centred any further out loses half of itself to the crop.
  { kind: "cargo", x: 78.0, y: 22.0, label: "cargo" },
  { kind: "shop", x: 45.0, y: 57.0 },
  { kind: "shop", x: 57.0, y: 68.0 },
  { kind: "shop", x: 37.5, y: 63.0 },
  { kind: "shop", x: 62.0, y: 41.0 },
];

const marker = (m) => `
  <div class="mk ${m.kind}" style="left:${m.x}%;top:${m.y}%">
    <i></i>${m.label ? `<b>${m.label}</b>` : ""}
  </div>`;

// The tokens below are copied from src/index.css rather than imported: this file
// is a standalone document with no build step, and a card that drifts from the
// app's colours is worse than a card that repeats four hex values.
const html = `<!doctype html>
<html><head><meta charset="utf-8" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Archivo:wght@400;600;700;800&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet" />
<style>
  :root {
    --bg-page: #121110;
    --accent: #cd412b;
    --accent-hover: #e05a42;
    --text-primary: #e8e5df;
    --text-secondary: #a09b93;
    --text-muted: #6e6962;
    --ok: #7aa860;
    --warn: #c98a2b;
    --danger-bright: #e05a42;
  }
  * { box-sizing: border-box; margin: 0; }
  body {
    width: 1200px; height: 630px; overflow: hidden;
    background: var(--bg-page);
    font-family: Archivo, system-ui, sans-serif;
    color: var(--text-primary);
    -webkit-font-smoothing: antialiased;
  }
  .card { position: relative; width: 1200px; height: 630px; overflow: hidden; }

  /* Map: the real Rustafied EU Long render the landing hero uses, bled off the
     right edge so it reads as a window onto a map rather than a pasted square. */
  .scene { position: absolute; right: -70px; top: -60px; width: 750px; height: 750px; }
  .scene img { width: 100%; height: 100%; display: block; }
  /* Grid, drawn the way the live map draws it: hairlines on the playable area. */
  .grid {
    position: absolute; inset: 13.5%;
    background-image:
      repeating-linear-gradient(90deg, rgba(232,229,223,.16) 0 1px, transparent 1px 8.34%),
      repeating-linear-gradient(180deg, rgba(232,229,223,.16) 0 1px, transparent 1px 8.34%);
  }
  /* Two scrims: one horizontal so the copy sits on near-solid page colour, one
     vertical so the bleed does not end in a hard edge at the top and bottom. */
  .scrim-x {
    position: absolute; inset: 0;
    background: linear-gradient(90deg, var(--bg-page) 0 34%, rgba(18,17,16,.94) 44%, rgba(18,17,16,.42) 66%, rgba(18,17,16,.12) 100%);
  }
  .scrim-y {
    position: absolute; inset: 0;
    background: linear-gradient(180deg, rgba(18,17,16,.75) 0, rgba(18,17,16,0) 24%, rgba(18,17,16,0) 74%, rgba(18,17,16,.8) 100%);
  }

  .mk { position: absolute; transform: translate(-50%, -50%); display: flex; flex-direction: column; align-items: center; gap: 3px; }
  .mk i { display: block; width: 11px; height: 11px; }
  .mk b {
    font-family: 'JetBrains Mono', monospace; font-weight: 500; font-size: 11px;
    letter-spacing: .06em; color: #e8e5df; text-shadow: 0 1px 3px rgba(0,0,0,.9);
  }
  .team i { border-radius: 50%; background: var(--accent-hover); box-shadow: 0 0 0 2px rgba(224,90,66,.28), 0 1px 4px rgba(0,0,0,.6); }
  .shop i { border-radius: 50%; width: 9px; height: 9px; background: var(--ok); box-shadow: 0 0 0 2px rgba(122,168,96,.24); }
  .heli i { width: 13px; height: 13px; background: var(--danger-bright); transform: rotate(45deg); }
  .heli b, .cargo b { text-transform: uppercase; }
  .cargo i { width: 12px; height: 12px; background: var(--warn); }

  .body { position: absolute; inset: 0; padding: 58px 64px; display: flex; flex-direction: column; }

  .brand { display: flex; align-items: center; gap: 14px; }
  .tile {
    width: 42px; height: 42px; background: var(--accent);
    display: grid; place-items: center;
    font-weight: 800; font-size: 25px; line-height: 1; color: #fff;
  }
  .word { font-weight: 800; font-size: 23px; letter-spacing: .17em; }

  h1 {
    margin-top: auto;
    font-size: 63px; line-height: 1.02; font-weight: 800; letter-spacing: -.022em;
    max-width: 600px;
  }
  /* Sized for the THUMBNAIL, not for this file. Discord renders the card about
     432px wide, roughly a third of what is drawn here, so anything set at a
     comfortable 21px arrives as 7px mush. Everything below the headline is
     therefore a size or two larger than the page would set it, and the copy is
     short enough that the extra size still fits two lines. */
  .lead {
    margin-top: 20px; max-width: 570px;
    font-size: 25px; line-height: 1.4; font-weight: 400; color: var(--text-secondary);
    text-wrap: balance;
  }

  .strip {
    margin-top: auto; padding-top: 34px;
    display: flex; align-items: center; gap: 13px;
    font-family: 'JetBrains Mono', monospace; font-size: 17px; font-weight: 500;
    letter-spacing: .1em; text-transform: uppercase; color: #837d75;
  }
  .strip .hot { color: var(--accent-hover); }
  .strip s { text-decoration: none; color: #3a3733; }
</style></head>
<body>
  <div class="card">
    <div class="scene">
      <img src="${mapDataUri}" alt="" />
      <div class="grid"></div>
    </div>
    <div class="scrim-x"></div>
    <div class="scrim-y"></div>
    <div class="scene" style="pointer-events:none">${MARKERS.map(marker).join("")}</div>

    <div class="body">
      <div class="brand"><div class="tile">R</div><div class="word">RUSTBOT</div></div>

      <h1>Your whole server<br />in one dashboard.</h1>
      <p class="lead">
        A hosted Rust+ bot. Live map in the browser,
        around 40 commands in team chat.
      </p>

      <div class="strip">
        <span class="hot">Free during beta</span><s>/</s>
        <span>Live map</span><s>/</s>
        <span>40 commands</span><s>/</s>
        <span>Discord bridge</span>
      </div>
    </div>
  </div>
</body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 2 });
await page.setContent(html, { waitUntil: "networkidle" });

// document.fonts.ready resolves before a webfont that is still in flight has
// been applied often enough to matter, and a card rendered in Segoe UI is not
// obviously wrong in a thumbnail. Assert Archivo actually loaded instead.
const gotArchivo = await page.evaluate(async () => {
  await document.fonts.ready;
  return document.fonts.check('800 63px Archivo');
});
if (!gotArchivo) {
  await browser.close();
  throw new Error("og-cover: Archivo did not load (offline?). The card would render in a fallback face.");
}

// deviceScaleFactor 2 renders at 2400x1260 and the screenshot is downscaled to
// 1200x630 on write, which is what keeps the 11px marker labels from crawling.
const shot = await page.screenshot({ type: "jpeg", quality: 90, clip: { x: 0, y: 0, width: 1200, height: 630 }, scale: "css" });
await browser.close();

const out = resolve(pub, "og-cover.jpg");
await writeFile(out, shot);
console.log(`og-cover: wrote ${out} (${Math.round(shot.length / 1024)} KB, 1200x630)`);
console.log("og-cover: now bump ?v= on og:image in index.html so Discord and Cloudflare refetch it");
