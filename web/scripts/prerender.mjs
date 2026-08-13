// NOTE ON web/index.html (moved out of the file itself 2026-08-01): those are
// the LANDING page's tags, and also the fallback for every route that is not
// prerendered — dashboard, live view, admin, all behind a login and none of them
// indexable. This script rewrites title, description, og:title, og:description
// and og:url per page and adds a self-referencing canonical, as it bakes each
// public route into its own HTML file. IT MATCHES THOSE TAGS BY SHAPE, so keep
// them one per line in index.html and keep the attribute order.
//
// og:image is 1200x630 because that is what a large card wants; the square logo
// it replaced rendered as a thumbnail beside the text instead of a banner above.
//
// The comments used to sit in index.html, which meant every prerendered page
// shipped them to every visitor.
// Build step 3 of 3: turn the SSR bundle into real HTML files.
//
//   vite build                    -> dist/            (client bundle + index.html template)
//   vite build --ssr entry-server -> dist-ssr/        (the same app, compiled for node)
//   node scripts/prerender.mjs    -> dist/<slug>/index.html, sitemap.xml, robots.txt
//
// Why this exists: the site is a client-rendered SPA, so the HTML a crawler
// receives contained a single empty <div id="root"> and nothing else. The
// dashboard can stay that way (it is behind a login and nobody indexes it), but
// the marketing surface cannot: no body text means no ranking, and the site was
// not in the index at all.
//
// Nothing here runs in production. The output is static files served by nginx.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, "../dist");
const ORIGIN = "https://rustbot.ccdray.com";

// pathToFileURL, not the bare path: on Windows an absolute path starts with a
// drive letter and node's ESM loader reads "C:" as an unsupported URL scheme.
// The image builds on Linux, where the bare path happens to work, so this would
// have been a "works in Docker, broken on the dev machine" trap.
const { render, pages } = await import(
  pathToFileURL(resolve(here, "../dist-ssr/entry-server.js")).href
);

const ROOT_MARKER = '<div id="root"></div>';
const template = await readFile(resolve(dist, "index.html"), "utf8");

// The template is dist/index.html, which this script also OVERWRITES (the
// landing page is one of the pages). Run it twice without an intervening
// `vite build` and the second run reads an already-filled root, finds no marker
// to replace, and writes nine copies of the landing page under nine URLs —
// silently, with a 0 exit code. That is duplicate content on every URL, which is
// the single worst outcome for the thing this script exists to fix. Fail loudly
// instead.
if (!template.includes(ROOT_MARKER)) {
  throw new Error(
    "dist/index.html has already been prerendered (no empty #root to fill).\n" +
      "Run the whole pipeline instead: npm run build",
  );
}

/** Escape for an HTML attribute value. Page copy is ours, but it contains
 *  quotes and ampersands and a broken meta tag is silently invisible. */
const attr = (value) =>
  String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// The og:image version, read out of the template rather than repeated here.
// It used to be a second hardcoded "?v=2" with a comment saying "bump both
// together" — which is precisely what did not happen: index.html reached ?v=3
// while this block still advertised ?v=2, so the JSON-LD pointed at a cached
// older card. Deriving it makes the drift impossible rather than forbidden.
const ogImage =
  template.match(/og:image" content="([^"]+)"/)?.[1] ?? `${ORIGIN}/og-cover.jpg`;

// The one structured-data block, on the landing page only. Google reads this to
// understand what the site IS: an application, in a browser.
//
// It used to carry `offers: {price: "0"}`, which is how you make "free" a
// machine-readable claim. Removed 2026-08-04 with the rest of the sales layer,
// and deliberately NOT restored when sign-ups opened (2026-08-13): an Offer in
// structured data is a literal advertisement, the kind search engines render as
// a price on a result card, and the owner wants "free" stated quietly in the
// copy rather than promoted.
const jsonLd = (page) =>
  JSON.stringify({
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "Rustbot",
    applicationCategory: "GameApplication",
    operatingSystem: "Web",
    url: `${ORIGIN}/`,
    description: page.description,
    image: ogImage,
  });

/**
 * Swap the template's head tags for this page's. The template carries the
 * landing page's tags (it is also the shell every non-prerendered SPA route
 * gets), so each replacement is a targeted rewrite rather than an append —
 * appending would leave two titles and two descriptions per page.
 */
const withHead = (html, page, url) => {
  let out = html
    .replace(/<title>[\s\S]*?<\/title>/, `<title>${attr(page.title)}</title>`)
    .replace(
      /<meta\s+name="description"[\s\S]*?\/>/,
      `<meta name="description" content="${attr(page.description)}" />`,
    )
    .replace(
      /<meta\s+property="og:title"[\s\S]*?\/>/,
      `<meta property="og:title" content="${attr(page.title)}" />`,
    )
    .replace(
      /<meta\s+property="og:description"[\s\S]*?\/>/,
      `<meta property="og:description" content="${attr(page.description)}" />`,
    )
    .replace(
      /<meta\s+property="og:url"[\s\S]*?\/>/,
      `<meta property="og:url" content="${attr(url)}" />`,
    )
    // Self-referencing canonical on every page: the same content is reachable
    // with and without a trailing slash, and this is what tells a crawler which
    // spelling is the real one.
    .replace("</head>", `  <link rel="canonical" href="${attr(url)}" />\n  </head>`);

  if (page.slug === "") {
    out = out.replace(
      "</head>",
      `  <script type="application/ld+json">${jsonLd(page)}</script>\n  </head>`,
    );
  }
  return out;
};

const written = [];

for (const page of pages) {
  const path = page.slug === "" ? "/" : `/${page.slug}`;
  const url = `${ORIGIN}${path}`;
  const body = render(path);

  // Function replacement, not a string: "$&" and friends in the rendered markup
  // would otherwise be interpreted as replacement patterns.
  const html = withHead(template, page, url).replace(
    ROOT_MARKER,
    () => `<div id="root">${body}</div>`,
  );

  const file = page.slug === "" ? resolve(dist, "index.html") : resolve(dist, page.slug, "index.html");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, html, "utf8");
  written.push({ path, bytes: html.length, title: page.title });
}

// One sitemap, generated from the same list the routes and the footer come
// from, so a page cannot be live and unlisted (or listed and 404).
const stamp = new Date().toISOString().slice(0, 10);
await writeFile(
  resolve(dist, "sitemap.xml"),
  `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    pages
      .map((page) => {
        const path = page.slug === "" ? "/" : `/${page.slug}`;
        const priority = page.slug === "" ? "1.0" : "0.8";
        return (
          `  <url>\n` +
          `    <loc>${ORIGIN}${path}</loc>\n` +
          `    <lastmod>${stamp}</lastmod>\n` +
          `    <changefreq>weekly</changefreq>\n` +
          `    <priority>${priority}</priority>\n` +
          `  </url>\n`
        );
      })
      .join("") +
    `</urlset>\n`,
  "utf8",
);

// Everything public is crawlable; the app behind the login is not worth a
// crawler's time and cannot be read without a token anyway. Disallowing those
// paths is a courtesy to the crawl budget, not a security measure.
await writeFile(
  resolve(dist, "robots.txt"),
  [
    "User-agent: *",
    "Allow: /",
    "Disallow: /dashboard",
    "Disallow: /servers/",
    "Disallow: /admin",
    "Disallow: /api/",
    "",
    `Sitemap: ${ORIGIN}/sitemap.xml`,
    "",
  ].join("\n"),
  "utf8",
);

console.log(`prerendered ${written.length} pages:`);
for (const page of written) {
  console.log(`  ${page.path.padEnd(30)} ${String(page.bytes).padStart(7)} bytes  ${page.title}`);
}
console.log("  sitemap.xml + robots.txt written");
