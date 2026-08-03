// Build public/favicon.ico out of public/favicon.svg.
//
//   node scripts/favicon-ico.mjs
//
// WHY THERE IS AN .ico AT ALL, when index.html already points at an SVG and two
// PNGs: /favicon.ico is requested by URL convention, not from the markup.
// Googlebot asks for it, and so does anything reading the site without parsing
// the HTML first. It was the only 404 in Search Console's crawl log.
//
// nginx used to answer that probe with a deliberate 404, because the SPA
// fallback was otherwise handing back index.html and a 200 of text/html is a
// worse answer than an honest miss. Shipping the real file satisfies the same
// rule with a better answer, so nginx.conf.template now serves it and 404s only
// if it is genuinely absent.
//
// Not part of `npm run build`: it needs a browser, and the icon changes about
// once a year. Run it by hand and commit the .ico, same as scripts/og-cover.mjs.
//
// Rendered through Chromium from the SVG rather than drawn separately, which is
// the rule ICONS.md sets for every raster fallback: two hand-made copies of one
// mark drift, and nobody notices, because the whole point of an icon is that you
// stop seeing it.
//
// Needs no network. See the comment on the render loop for why that is a
// property of the icon and not an oversight.

import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pub = resolve(here, "../public");

let chromium;
try {
  ({ chromium } = await import("playwright"));
} catch {
  console.log("favicon-ico: playwright not installed, skipping");
  process.exit(0);
}

// 16 for the tab strip, 32 for the bookmark bar and hi-dpi tabs, 48 for the
// Windows shortcut tile. An .ico is a container, so all three ride in one file
// and the client picks.
const SIZES = [16, 32, 48];

const svg = await readFile(resolve(pub, "favicon.svg"), "utf8");
const svgUri = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;

const browser = await chromium.launch();
const frames = [];

// Deliberately drawn through an <img>, not by inlining the SVG into the DOM.
//
// An SVG loaded AS AN IMAGE is sandboxed: it cannot fetch anything external,
// webfonts included. That is not a limitation to work around here, it is the
// exact condition the icon lives under in a real browser tab, where favicon.svg
// is also an image. So the R in the mark is never Archivo for anybody, on any
// machine, no matter what the site's top bar uses. It resolves down the SVG's
// own fallback chain to whatever the client has, which is why that chain is
// written out in the file.
//
// Inlining the SVG here and loading Archivo would produce a prettier .ico that
// no longer matched the .svg sitting next to it in the same <head>. Same
// condition, same output.
for (const size of SIZES) {
  const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
  await page.setContent(
    `<style>html,body{margin:0;padding:0;background:transparent}img{display:block;width:${size}px;height:${size}px}</style>` +
      `<img src="${svgUri}" />`,
  );
  await page.waitForFunction(() => {
    const img = document.querySelector("img");
    return img?.complete && img.naturalWidth > 0;
  });
  // omitBackground keeps the alpha the rx=4 corners need. Without it the
  // rounded corners come back white and the tile looks clipped on a dark tab.
  frames.push({ size, buf: await page.screenshot({ type: "png", omitBackground: true }) });
  await page.close();
}

await browser.close();

/**
 * Wrap PNG frames in an ICO container.
 *
 * PNG payloads (rather than the original BMP+AND-mask) have been legal in .ico
 * since Vista and are what every browser and crawler in scope reads. The 1-byte
 * dimension fields are why 256 is the format's ceiling: 0 means 256 there.
 */
const ico = (frames) => {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // 1 = icon
  header.writeUInt16LE(frames.length, 4);

  const dir = Buffer.alloc(16 * frames.length);
  let offset = header.length + dir.length;

  frames.forEach((frame, i) => {
    const at = i * 16;
    dir.writeUInt8(frame.size >= 256 ? 0 : frame.size, at); // width
    dir.writeUInt8(frame.size >= 256 ? 0 : frame.size, at + 1); // height
    dir.writeUInt8(0, at + 2); // palette size, 0 = truecolour
    dir.writeUInt8(0, at + 3); // reserved
    dir.writeUInt16LE(1, at + 4); // colour planes
    dir.writeUInt16LE(32, at + 6); // bits per pixel
    dir.writeUInt32LE(frame.buf.length, at + 8);
    dir.writeUInt32LE(offset, at + 12);
    offset += frame.buf.length;
  });

  return Buffer.concat([header, dir, ...frames.map((f) => f.buf)]);
};

const out = resolve(pub, "favicon.ico");
const bytes = ico(frames);
await writeFile(out, bytes);
console.log(`favicon-ico: wrote ${out} (${bytes.length} bytes, ${SIZES.join("/")}px)`);
